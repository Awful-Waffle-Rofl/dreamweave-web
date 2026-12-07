/**
 * The page-side scripts of tools/probe-doorway-cull-ab.ts, as pure builders. They are strings evaluated in the game page, where none of the
 * probe's Node identifiers exist: every value a script needs must be interpolated by the builder. Keeping them here lets
 * tests/verify-probe-doorway-cull-scripts.ts build each one for every mode and run it in a sandbox with a stub `window`, which is what would have
 * caught `CASTERS` used bare inside the hook check (live run 2026-12-04: `ReferenceError: CASTERS is not defined`).
 */

/**
 * The probe's A/B modes: the cull itself, the caster rule, the doorway flood, or one of the doorway occlusion rules (`doorclose` = rule 1, a closed opaque door blocks its
 * doorway; `doorquery` = rule 2, a doorway whose mark draw reads zero opens nothing; `occlusion` = both; `defaults` = what the page does with no switches, the flood and both rules, against all three off). A boolean stands for the casters rule (true) or the cull (false), as before the flood.
 */
export type AbMode = 'cull' | 'casters' | 'flood' | 'doorclose' | 'doorquery' | 'occlusion' | 'defaults';
export function abModeOf(m: boolean | AbMode): AbMode { return m === true ? 'casters' : m === false ? 'cull' : m; }
/** The occlusion modes: the flood stays ON on both sides and the A/B is the rule(s) (A = rule off, or dry for the query rule so its answers keep accumulating; B = rule on). */
export function isRuleMode(m: boolean | AbMode): boolean { const x = abModeOf(m); return x === 'doorclose' || x === 'doorquery' || x === 'occlusion' || x === 'defaults'; }

/** The hook check: answers the name of the first missing hook, or '' when the page has them all. */
export function hookCheckScript(mode: boolean | AbMode): string {
  const m = abModeOf(mode);
  return `(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d.setDoorwayRectCull !== 'function') return 'acDebug.setDoorwayRectCull';
    if (${m === 'casters'} && typeof d.setCullCasters !== 'function') return 'acDebug.setCullCasters';
    if (${m === 'flood' || isRuleMode(m)} && typeof d.setDoorwayFlood !== 'function') return 'acDebug.setDoorwayFlood';
    if (${m === 'doorclose' || m === 'occlusion' || m === 'defaults'} && typeof d.setDoorClose !== 'function') return 'acDebug.setDoorClose';
    if (${m === 'doorquery' || m === 'occlusion' || m === 'defaults'} && typeof d.setDoorwayQuery !== 'function') return 'acDebug.setDoorwayQuery';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    return '';
  })()`;
}

/**
 * The doorway walk and both occlusion rules are ON by default, and a toggle that is not one of them (the union cull itself, the caster list) would be measured with them live on both sides:
 * its A/B would price their interplay, not itself. This holds the flood (when `flood`) and both rules explicitly off through the acDebug overrides (a page without a hook has none to hold).
 */
export function holdOcclusionOffScript(flood: boolean): string {
  return `${flood ? "if (typeof window.acDebug.setDoorwayFlood === 'function') window.acDebug.setDoorwayFlood(false); " : ''}if (typeof window.acDebug.setDoorClose === 'function') window.acDebug.setDoorClose(false, false); if (typeof window.acDebug.setDoorwayQuery === 'function') window.acDebug.setDoorwayQuery(false, false);`;
}

/**
 * Installs `window.__abSet(b)`, the switch pixelAB flips between its A (false) and B (true) renders. AB=casters: the cull stays on, the toggle is
 * `acDebug.setCullCasters`, and every switch is logged (`window.__abLog`) with the counts it answered (culled, casters hidden) and the state it was answered in. Otherwise the toggle is the cull itself.
 */
export function abSetScript(mode: boolean | AbMode, proxy = false): string {
  const m = abModeOf(mode);
  if (m === 'defaults') {
    // AB=defaults: B = the page as it ships, NO override on the flood or either rule (null follows the page switches, which must be unset, so the DreamWeave defaults decide); A = all three explicitly off,
    // except rule 2 which runs DRY (its queries keep running and hide nothing, so B's answers are not cold and both sides see the same query age, as AB=doorquery does). Each switch logs the three
    // rules' reported state, so a page that was not on by default (or an override that was not released) is caught instead of passing as a no-op.
    return `(() => {
        const d = window.acDebug;
        d.setDoorwayRectCull(true); window.__abLog = [];
        const state = () => { const out = { active: null }; try { out.active = window.__ac.gfx.get().active; } catch (_) {} return out; };
        const rules = () => { const f = d.setDoorwayFlood(), c = d.setDoorClose(), q = d.setDoorwayQuery(); const o = (x) => ({ on: !!x.on, override: x.override === undefined ? null : x.override, dry: !!x.dry }); return { flood: o(f), close: o(c), query: o(q) }; };
        window.__abSet = (b) => {
          let r = null;
          if (b) { d.setDoorwayQuery(null, false); d.setDoorClose(null, false); r = d.setDoorwayFlood(null, false); }
          else { d.setDoorwayQuery(true, true); d.setDoorClose(false, false); r = d.setDoorwayFlood(false, false); }
          window.__abLog.push({ on: !!b, culled: (r.culled | 0) + (r.furnitureCulled | 0) + (r.objectPartsCulled | 0), floodCulled: r.floodCulled | 0, floodGates: r.floodGates | 0, floodFallbackGates: r.floodFallbackGates | 0, floodRooms: r.floodRooms | 0,
            deadGates: r.deadGatesActual | 0, doorBlockedGates: r.doorBlockedGates | 0, queryHiddenGates: r.queryHiddenGates | 0, erasesHidden: r.erasesHidden | 0, rules: rules(), ...state() });
          return r;
        };
      })()`;
  }
  if (isRuleMode(m)) {
    // AB=doorclose|doorquery|occlusion: the cull and the flood stay on; A = the rule(s) off (the query rule dry: its queries keep running so its answers are the same age on both sides), B = on.
    const close = m === 'doorclose' || m === 'occlusion', query = m === 'doorquery' || m === 'occlusion';
    return `(() => {
        const d = window.acDebug;
        d.setDoorwayRectCull(true); d.setDoorwayFlood(true, false); window.__abLog = [];
        // The rules are on by default: the rule(s) NOT under test are held explicitly off on both sides, so the A/B is the named rule alone.
        if (${!close}) d.setDoorClose(false, false);
        if (${!query}) d.setDoorwayQuery(false, false);
        if (${query}) d.setDoorwayQuery(true, true, ${proxy});
        const state = () => { const out = { active: null }; try { out.active = window.__ac.gfx.get().active; } catch (_) {} return out; };
        window.__abSet = (b) => {
          let r = null;
          if (${close}) r = d.setDoorClose(!!b, false);
          if (${query}) r = d.setDoorwayQuery(true, !b, ${proxy});
          window.__abLog.push({ on: !!b, culled: (r.culled | 0) + (r.furnitureCulled | 0) + (r.objectPartsCulled | 0), floodCulled: r.floodCulled | 0, floodGates: r.floodGates | 0, floodFallbackGates: r.floodFallbackGates | 0, floodRooms: r.floodRooms | 0,
            deadGates: r.deadGatesActual | 0, doorBlockedGates: r.doorBlockedGates | 0, queryHiddenGates: r.queryHiddenGates | 0, erasesHidden: r.erasesHidden | 0, ...state() });
          return r;
        };
      })()`;
  }
  if (m === 'flood') {
    // AB=flood: the cull stays on and the flood is the toggle (A off, B on). Every switch is logged with the whole cull's counts, the flood's, and the state it was answered in.
    return `(() => {
        window.acDebug.setDoorwayRectCull(true); window.acDebug.setDoorwayFlood(false); window.__abLog = [];
        // Both occlusion rules are on by default and need the flood: hold them off on both sides so the A/B is the flood alone (a page without the hooks has no rules to hold).
        if (typeof window.acDebug.setDoorClose === 'function') window.acDebug.setDoorClose(false, false);
        if (typeof window.acDebug.setDoorwayQuery === 'function') window.acDebug.setDoorwayQuery(false, false);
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
        // The flood and both occlusion rules are on by default: held off on both sides, so the A/B is the caster list alone.
        ${holdOcclusionOffScript(true)}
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
    : `(() => { ${holdOcclusionOffScript(true)} window.__abSet = (b) => window.acDebug.setDoorwayRectCull(b); })()`;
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
export const RESTORE_PAGE_SCRIPT = `(() => { try { window.acDebug.setDoorwayRectCull(true); if (typeof window.acDebug.setCullCasters === 'function') window.acDebug.setCullCasters(true); if (typeof window.acDebug.setDoorwayFlood === 'function') window.acDebug.setDoorwayFlood(null); if (typeof window.acDebug.setDoorClose === 'function') window.acDebug.setDoorClose(null); if (typeof window.acDebug.setDoorwayQuery === 'function') window.acDebug.setDoorwayQuery(null); window.acDebug.freezeTimeOfDay(null); } catch {} })()`;

/**
 * In-page fragments (`d` is window.acDebug) for the single-rule probes (probe-doorway-rule1-diff / -rule1-shots / -moving-ab): the flood and both occlusion rules are ON by default,
 * so an A/B of one rule holds the OTHER rule explicitly off on both sides (a rule left on would sit in both renders and in the diff). Rule 1 needs the flood and rule 2 does not;
 * both are probed with the flood live, as the page runs.
 */
export const RULE1_SWITCH_JS = 'const setRule = (b) => { d.setDoorwayFlood(true, false); d.setDoorwayQuery(false, false); d.setDoorClose(b ? true : false, false); };';
export const RULE2_SWITCH_JS = 'const rule = (on) => { d.setDoorwayFlood(true, false); d.setDoorClose(false, false); d.setDoorwayQuery(on ? true : false, false); };';
/** Gives every override back to the page (null follows the page switch), whichever rule the probe was driving. */
export const RESTORE_RULES_JS = 'd.setDoorClose(null); d.setDoorwayQuery(null); d.setDoorwayFlood(null);';
/** The door-swing probe's setup: the flood and rule 1 live, rule 2 held off (the probe watches rule 1's door alone). */
export const DOOR_SWING_SETUP_SCRIPT = 'window.acDebug.setDoorwayFlood(true, false); window.acDebug.setDoorwayQuery(false, false); window.acDebug.setDoorClose(true, false)';
export const DOOR_SWING_RESTORE_SCRIPT = 'window.acDebug.setDoorClose(null); window.acDebug.setDoorwayQuery(null); window.acDebug.setDoorwayFlood(null)';
