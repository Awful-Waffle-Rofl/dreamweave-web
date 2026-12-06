/**
 * The page-side scripts of tools/probe-doorway-cull-ab.ts, as pure builders. They are strings evaluated in the game page, where none of the
 * probe's Node identifiers exist: every value a script needs must be interpolated by the builder. Keeping them here lets
 * tests/verify-probe-doorway-cull-scripts.ts build each one for every mode and run it in a sandbox with a stub `window`, which is what would have
 * caught `CASTERS` used bare inside the hook check (live run 2026-12-04: `ReferenceError: CASTERS is not defined`).
 */

/** The probe's A/B modes: the cull itself, the caster rule, or the doorway flood. A boolean stands for the casters rule (true) or the cull (false), as before the flood. */
export type AbMode = 'cull' | 'casters' | 'flood';
export function abModeOf(m: boolean | AbMode): AbMode { return m === true ? 'casters' : m === false ? 'cull' : m; }

/** The hook check: answers the name of the first missing hook, or '' when the page has them all. */
export function hookCheckScript(mode: boolean | AbMode): string {
  const m = abModeOf(mode);
  return `(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d.setDoorwayRectCull !== 'function') return 'acDebug.setDoorwayRectCull';
    if (${m === 'casters'} && typeof d.setCullCasters !== 'function') return 'acDebug.setCullCasters';
    if (${m === 'flood'} && typeof d.setDoorwayFlood !== 'function') return 'acDebug.setDoorwayFlood';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    return '';
  })()`;
}

/**
 * Installs `window.__abSet(b)`, the switch pixelAB flips between its A (false) and B (true) renders. AB=casters: the cull stays on, the toggle is
 * `acDebug.setCullCasters`, and every switch is logged (`window.__abLog`) with the counts it answered (culled, casters hidden) and the state it was answered in. Otherwise the toggle is the cull itself.
 */
export function abSetScript(mode: boolean | AbMode): string {
  const m = abModeOf(mode);
  if (m === 'flood') {
    // AB=flood: the cull stays on and the flood is the toggle (A off, B on). Every switch is logged with the whole cull's counts, the flood's, and the state it was answered in.
    return `(() => {
        window.acDebug.setDoorwayRectCull(true); window.acDebug.setDoorwayFlood(false); window.__abLog = [];
        const state = () => {
          const ac = window.__ac, out = { active: null };
          try { out.active = ac.gfx.get().active; } catch (_) {}
          return out;
        };
        window.__abSet = (b) => {
          const r = window.acDebug.setDoorwayFlood(!!b);
          window.__abLog.push({ on: !!b, culled: (r.culled | 0) + (r.furnitureCulled | 0) + (r.objectPartsCulled | 0), floodCulled: r.floodCulled | 0, floodGates: r.floodGates | 0, floodFallbackGates: r.floodFallbackGates | 0, floodRooms: r.floodRooms | 0, ...state() });
          return r;
        };
      })()`;
  }
  return m === 'casters'
    ? `(() => {
        window.acDebug.setDoorwayRectCull(true); window.__abLog = [];
        // What the page holds when a switch is answered: the preset in force and whether it carries shadows (a frame-time shed lowers both), the shadow pass gate.
        const state = () => {
          const ac = window.__ac, out = { active: null, shadowsEffect: null, gate: null, strength: null };
          try { const g = ac.gfx.get(); out.active = g.active; out.shadowsEffect = g.effects.shadows === true; } catch (_) {}
          try { const i = ac.gfxDebug.info(); if (i && i.shadows) { out.gate = i.shadows.active === true; out.strength = i.shadows.strength; } } catch (_) {}
          return out;
        };
        window.__abSet = (b) => {
          const r = window.acDebug.setCullCasters(!!b);
          window.__abLog.push({ on: !!b, culled: (r.furnitureCulled | 0) + (r.objectPartsCulled | 0), casters: r.castersHidden | 0, shadowsLive: r.shadowsLive === undefined ? null : r.shadowsLive === true, ...state() });
          return r;
        };
      })()`
    : `window.__abSet = (b) => window.acDebug.setDoorwayRectCull(b)`;
}

/** Sets the preset (unless the scenario pinned its own) and the water mirror to full rate. */
export function presetScript(preset: string, setPreset: boolean): string {
  return `(() => {
          const ac = window.__ac;
          if (${setPreset}) ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
          if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', true); } catch {} }
        })()`;
}

export function freezeTimeScript(time: number | null): string { return `window.acDebug.freezeTimeOfDay(${time})`; }

/** After a row: whether the indoor view is up, and the cull's stats with the cull switched back on. */
export const AFTER_ROW_SCRIPT = `(() => ({ indoorView: window.__ac.sceneManager.indoorView !== null, stats: window.acDebug.setDoorwayRectCull(true) }))()`;

/** Clears the per-row switch log. */
export const RESET_AB_LOG_SCRIPT = 'window.__abLog = []';
/** Reads the switch log. */
export const READ_AB_LOG_SCRIPT = 'window.__abLog';
/** The active gfx preset's name. */
export const ACTIVE_PRESET_SCRIPT = 'window.__ac.gfx.get().active';
/** Removes the control's null draws. */
export const REMOVE_NULL_DRAWS_SCRIPT = `(() => { for (const o of window.__nullDraws ?? []) o.removeFromParent(); window.__nullDraws = []; window.__inplaceUndo?.(); })()`;
/** Puts the page back after the run: the cull and the caster toggle on, the clock free. */
export const RESTORE_PAGE_SCRIPT = `(() => { try { window.acDebug.setDoorwayRectCull(true); if (typeof window.acDebug.setCullCasters === 'function') window.acDebug.setCullCasters(true); if (typeof window.acDebug.setDoorwayFlood === 'function') window.acDebug.setDoorwayFlood(null); window.acDebug.freezeTimeOfDay(null); } catch {} })()`;
