/**
 * tools/probe-doorway-cull-ab.ts evaluates strings in the game page, where none of its Node identifiers exist. A live AB=casters run died with
 * `ReferenceError: CASTERS is not defined` because the hook check used the Node constant inside its backtick script. The scripts now come from
 * tools/lib/doorway-cull-ab-scripts.ts; this runs every one, for every mode, in a vm context whose only global is a stub `window`, so a bare Node
 * identifier is a ReferenceError here instead of a crashed live run.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { rule1DiffTask } from '../tools/probe-doorway-rule1-diff.ts';
import { emergeTask, movingTask } from '../tools/probe-doorway-moving-ab.ts';
import {
  ACTIVE_PRESET_SCRIPT, AFTER_ROW_SCRIPT, abModeOf, isRuleMode, READ_AB_LOG_SCRIPT, REMOVE_NULL_DRAWS_SCRIPT, RESET_AB_LOG_SCRIPT, RESTORE_PAGE_SCRIPT, abSetScript, freezeTimeScript,
  hookCheckScript, presetScript, DOOR_SWING_RESTORE_SCRIPT, DOOR_SWING_SETUP_SCRIPT, RESTORE_RULES_JS, RULE1_SWITCH_JS, RULE2_SWITCH_JS, holdOcclusionOffScript,
} from '../tools/lib/doorway-cull-ab-scripts.ts';

interface Calls { log: string[] }

/** A page with every hook the probe reads; `drop` removes acDebug members to exercise the refusal paths. */
function stubWindow(c: Calls, drop: string[] = []): Record<string, unknown> {
  const stats = { furnitureCulled: 3, objectPartsCulled: 4 };
  const acDebug: Record<string, unknown> = {
    setDoorwayRectCull: (b: boolean) => { c.log.push(`cull ${b}`); return stats; },
    setCullCasters: (b?: boolean) => { c.log.push(`casters ${b}`); return { on: b, ...stats, castersHidden: b ? 5 : 0, shadowsLive: true }; },
    setDoorwayFlood: (b?: boolean | null) => { c.log.push(`flood ${b}`); return { on: !!b, override: b ?? null, ...stats, culled: 2, floodCulled: b ? 9 : 0, floodGates: b ? 4 : 0, floodFallbackGates: 0, floodRooms: b ? 6 : 0 }; },
    setDoorClose: (on?: boolean | null, dry?: boolean) => { c.log.push(`close ${on} ${dry}`); return { ...stats, culled: 2, deadGatesActual: on && !dry ? 4 : 0, doorBlockedGates: on && !dry ? 4 : 0 }; },
    setDoorwayQuery: (on?: boolean | null, dry?: boolean, proxy?: boolean) => { c.log.push(`query ${on} ${dry} ${proxy}`); return { ...stats, culled: 2, deadGatesActual: on && !dry ? 12 : 0, queryHiddenGates: 12, erasesHidden: on && !dry ? 12 : 0 }; },
    setPlayerYaw: () => undefined,
    freezeTimeOfDay: (t: number | null) => { c.log.push(`time ${t}`); },
  };
  for (const d of drop) delete acDebug[d];
  return {
    acDebug,
    __ac: {
      sceneManager: { indoorView: null },
      gfx: { setPreset: (p: string) => { c.log.push(`preset ${p}`); }, get: () => ({ active: 'high', effects: { shadows: true } }) },
      gfxDebug: { set: (k: string, v: unknown) => { c.log.push(`gfxDebug ${k} ${String(v)}`); }, info: () => ({ shadows: { active: true, strength: 0.8 } }) },
    },
  };
}

/** Evaluate a page script the way page.evaluate does: its own global scope holding only `window`. */
function inPage(script: string, win: Record<string, unknown>): unknown {
  return runInNewContext(script, { window: win });
}

describe('probe-doorway-cull-ab page scripts run with nothing but window', () => {
  for (const casters of [false, true]) {
    const mode = casters ? 'AB=casters' : 'AB=cull';

    it(`${mode}: the hook check answers '' on a full page, and names the first missing hook`, () => {
      expect(inPage(hookCheckScript(casters), stubWindow({ log: [] }))).toBe('');
      expect(inPage(hookCheckScript(casters), stubWindow({ log: [] }, ['setDoorwayRectCull']))).toBe('acDebug.setDoorwayRectCull');
      expect(inPage(hookCheckScript(casters), stubWindow({ log: [] }, ['setPlayerYaw']))).toBe('acDebug.setPlayerYaw/freezeTimeOfDay');
      // Only AB=casters needs setCullCasters.
      expect(inPage(hookCheckScript(casters), stubWindow({ log: [] }, ['setCullCasters']))).toBe(casters ? 'acDebug.setCullCasters' : '');
    });

    it(`${mode}: __abSet switches the right toggle`, () => {
      const c: Calls = { log: [] };
      const win = stubWindow(c);
      inPage(abSetScript(casters), win);
      const set = win.__abSet as (b: boolean) => unknown;
      expect(typeof set).toBe('function');
      // The flood and both occlusion rules are on by default: held explicitly off on both sides, so the toggle is the only difference (review F3).
      expect(c.log).toEqual(casters
        ? ['cull true', 'flood false', 'close false false', 'query false false undefined']
        : ['flood false', 'close false false', 'query false false undefined']);
      c.log.length = 0;
      set(true); set(false);
      if (casters) {
        expect(c.log).toEqual(['casters true', 'casters false']);
        // Each switch is logged with the counts it answered and the state it was answered in (preset, its shadow effect, the shadow gate).
        const state = { shadowsLive: true, active: 'high', shadowsEffect: true, gate: true, strength: 0.8 };
        expect(win.__abLog).toEqual([{ on: true, culled: 7, casters: 5, ...state }, { on: false, culled: 7, casters: 0, ...state }]);
        expect(inPage(READ_AB_LOG_SCRIPT, win)).toEqual(win.__abLog);
        inPage(RESET_AB_LOG_SCRIPT, win);
        expect(win.__abLog).toEqual([]);
      } else {
        expect(c.log).toEqual(['cull true', 'cull false']);
      }
    });
  }

  it('AB=flood: the hook check names the flood hook, __abSet switches the flood only (the cull stays on) and logs what each switch answered', () => {
    expect(inPage(hookCheckScript('flood'), stubWindow({ log: [] }))).toBe('');
    expect(inPage(hookCheckScript('flood'), stubWindow({ log: [] }, ['setDoorwayFlood']))).toBe('acDebug.setDoorwayFlood');
    // The other modes do not need it.
    expect(inPage(hookCheckScript('cull'), stubWindow({ log: [] }, ['setDoorwayFlood']))).toBe('');
    expect(inPage(hookCheckScript('casters'), stubWindow({ log: [] }, ['setDoorwayFlood']))).toBe('');
    const c: Calls = { log: [] };
    const win = stubWindow(c);
    inPage(abSetScript('flood'), win);
    // the occlusion rules are on by default: both are held off so the flood is the only difference
    expect(c.log).toEqual(['cull true', 'flood false', 'close false false', 'query false false undefined']);
    c.log.length = 0;
    const set = win.__abSet as (b: boolean) => unknown;
    set(true); set(false);
    expect(c.log).toEqual(['flood true', 'flood false']);
    expect(win.__abLog).toEqual([
      { on: true, culled: 9, floodCulled: 9, floodGates: 4, floodFallbackGates: 0, floodRooms: 6, active: 'high' },
      { on: false, culled: 9, floodCulled: 0, floodGates: 0, floodFallbackGates: 0, floodRooms: 0, active: 'high' },
    ]);
    inPage(RESET_AB_LOG_SCRIPT, win);
    expect(win.__abLog).toEqual([]);
  });

  it('AB=doorclose|doorquery|occlusion: the hook check names the missing hook, the cull and flood stay on, A = rule off (query dry), B = rule on, and every switch is logged', () => {
    for (const m of ['doorclose', 'doorquery', 'occlusion'] as const) expect(isRuleMode(m)).toBe(true);
    for (const m of ['cull', 'casters', 'flood'] as const) expect(isRuleMode(m)).toBe(false);
    expect(inPage(hookCheckScript('doorclose'), stubWindow({ log: [] }))).toBe('');
    expect(inPage(hookCheckScript('doorclose'), stubWindow({ log: [] }, ['setDoorClose']))).toBe('acDebug.setDoorClose');
    expect(inPage(hookCheckScript('doorquery'), stubWindow({ log: [] }, ['setDoorwayQuery']))).toBe('acDebug.setDoorwayQuery');
    expect(inPage(hookCheckScript('doorquery'), stubWindow({ log: [] }, ['setDoorClose']))).toBe('');
    expect(inPage(hookCheckScript('occlusion'), stubWindow({ log: [] }, ['setDoorClose']))).toBe('acDebug.setDoorClose');
    expect(inPage(hookCheckScript('occlusion'), stubWindow({ log: [] }, ['setDoorwayFlood']))).toBe('acDebug.setDoorwayFlood');
    const run = (mode: 'doorclose' | 'doorquery' | 'occlusion') => {
      const c: Calls = { log: [] };
      const win = stubWindow(c);
      inPage(abSetScript(mode), win);
      const setup = [...c.log];
      c.log.length = 0;
      const set = win.__abSet as (b: boolean) => unknown;
      set(true); set(false);
      return { setup, toggles: [...c.log], logged: win.__abLog as Array<Record<string, unknown>> };
    };
    const close = run('doorclose');
    expect(close.setup).toEqual(['cull true', 'flood true', 'query false false undefined']); // rule 2 (on by default) is held off on both sides
    expect(close.toggles).toEqual(['close true false', 'close false false']);
    expect(close.logged.map((e) => [e.on, e.deadGates, e.doorBlockedGates])).toEqual([[true, 4, 4], [false, 0, 0]]);
    const query = run('doorquery');
    expect(query.setup).toEqual(['cull true', 'flood true', 'close false false', 'query true true false']); // rule 1 (on by default) is held off on both sides
    // B = on (dry false), A = dry: the queries keep running on both sides.
    expect(query.toggles).toEqual(['query true false false', 'query true true false']);
    expect(query.logged.map((e) => [e.on, e.deadGates, e.queryHiddenGates, e.erasesHidden])).toEqual([[true, 12, 12, 12], [false, 0, 12, 0]]);
    {
      const c: Calls = { log: [] };
      const win = stubWindow(c);
      inPage(abSetScript('doorquery', true), win);
      (win.__abSet as (b: boolean) => unknown)(true);
      expect(c.log).toEqual(['cull true', 'flood true', 'close false false', 'query true true true', 'query true false true']);
    }
    const both = run('occlusion');
    expect(both.toggles).toEqual(['close true false', 'query true false false', 'close false false', 'query true true false']);
  });

  it('AB=defaults: B releases every override (the page as it ships), A = flood and rule 1 explicitly off with rule 2 dry, and each switch logs the three rules\' state', () => {
    expect(isRuleMode('defaults')).toBe(true);
    for (const drop of ['setDoorwayFlood', 'setDoorClose', 'setDoorwayQuery']) expect(inPage(hookCheckScript('defaults'), stubWindow({ log: [] }, [drop])), drop).toBe(`acDebug.${drop}`);
    const c: Calls = { log: [] };
    const win = stubWindow(c);
    inPage(abSetScript('defaults'), win);
    expect(c.log).toEqual(['cull true']);
    c.log.length = 0;
    const set = win.__abSet as (b: boolean) => unknown;
    set(true); set(false);
    // B: the query and door overrides are released first, the flood last (its answer carries the cull's stats); the three reports ride after each switch.
    expect(c.log).toEqual([
      'query null false undefined', 'close null false', 'flood null', 'flood undefined', 'close undefined undefined', 'query undefined undefined undefined',
      'query true true undefined', 'close false false', 'flood false', 'flood undefined', 'close undefined undefined', 'query undefined undefined undefined',
    ]);
    const log = win.__abLog as Array<Record<string, unknown>>;
    expect(log.map((e) => e.on)).toEqual([true, false]);
    expect(log.every((e) => typeof e.rules === 'object' && e.rules !== null)).toBe(true);
  });

  it('a boolean still means the casters rule (true) or the cull (false), as before AB=flood', () => {
    expect(abModeOf(true)).toBe('casters');
    expect(abModeOf(false)).toBe('cull');
    expect(abModeOf('flood')).toBe('flood');
  });

  it('a page whose gfx handles throw still logs the switch (the state fields read null)', () => {
    const c: Calls = { log: [] };
    const win = stubWindow(c);
    (win.__ac as Record<string, unknown>).gfx = {};
    (win.__ac as Record<string, unknown>).gfxDebug = {};
    inPage(abSetScript(true), win);
    (win.__abSet as (b: boolean) => unknown)(true);
    expect(win.__abLog).toEqual([{ on: true, culled: 7, casters: 5, shadowsLive: true, active: null, shadowsEffect: null, gate: null, strength: null }]);
  });

  it('the preset script sets the preset unless the scenario pinned its own, and always sets the mirror rate', () => {
    for (const setPreset of [true, false]) {
      const c: Calls = { log: [] };
      inPage(presetScript('high', setPreset), stubWindow(c));
      expect(c.log).toEqual([...(setPreset ? ['preset high'] : []), 'gfxDebug waterMirrorFullRate true']);
    }
  });

  it('the remaining scripts evaluate (time, active preset, after-row, restore, null-draw removal)', () => {
    const c: Calls = { log: [] };
    const win = stubWindow(c);
    inPage(freezeTimeScript(0.9533), win);
    expect(inPage(ACTIVE_PRESET_SCRIPT, win)).toBe('high');
    expect(inPage(AFTER_ROW_SCRIPT, win)).toMatchObject({ indoorView: false, stats: { furnitureCulled: 3 } });
    inPage(REMOVE_NULL_DRAWS_SCRIPT, win);
    expect(win.__nullDraws).toEqual([]);
    c.log.length = 0;
    inPage(RESTORE_PAGE_SCRIPT, win);
    expect(c.log).toEqual(['cull true', 'casters true', 'flood null', 'close null undefined', 'query null undefined undefined', 'time null']);
  });

  it('the probe evaluates only builder output: no template literal is passed to page.evaluate in tools/probe-doorway-cull-ab.ts', () => {
    const src = readFileSync(resolve(__dirname, '../tools/probe-doorway-cull-ab.ts'), 'utf8');
    expect(src.match(/page\.evaluate\(\s*`/g)).toBeNull();
    expect(src.match(/page\.evaluate\(\s*'/g)).toBeNull();
  });

  it('the probe opens AB=casters with the pinned URL, reports failing pins with want and got, and writes through probeOutFile', () => {
    const src = readFileSync(resolve(__dirname, '../tools/probe-doorway-cull-ab.ts'), 'utf8');
    expect(src).toContain('url: pinnedSessionUrl(townScenario)');
    expect(src).toContain('failedPinLines(g.report!)');
    expect(src).toContain('summarizeAbLog(abLog, preset)');
    expect(src).toContain('rendersBeforeGrab: CASTERS || FLOOD || RULES ? CASTER_RENDERS_BEFORE_GRAB : 0');
    expect(src).toContain('summarizeFloodLog(abLog, preset, pose === \'town\')');
    expect(src).toContain('probeOutFile({');
    expect(src).toContain('pixelWhy(pixels, !CASTERS)');
    expect(src).toContain('summarizeShadowHalf(rows)');
    expect(src).toContain('if (!shadowHalf.ok) code = 1;');
    expect(src).toContain('shadowHalfExercised(sum, abLog)');
    expect(src).not.toContain("verification/perf'");
  });

  it('the rule-1 diff probe\'s page task parses as a script and reads no Node identifier (it needs the page to run: here its first window access fails, not a ReferenceError for a Node name)', () => {
    const script = rule1DiffTask(40);
    expect(() => new Function(`return ${script}`)).not.toThrow();
    expect(() => inPage(script, { __ac: { sceneManager: { renderer: { getContext: () => ({ drawingBufferWidth: 4, drawingBufferHeight: 4 }) } } }, acDebug: {} })).not.toThrow(/is not defined/);
  });

  it('the moving-camera probe\'s page task parses as an async script and reads no Node identifier', () => {
    const script = movingTask({ yaw0: 1, spanDeg: 70, speeds: [0.4, 2.5], settleFrames: 90, stride: 4, floor: 24, thresh: 8 });
    expect(() => new Function(`return ${script}`)).not.toThrow();
    expect(script).toContain('requestAnimationFrame');
    expect(script).toContain('sm.render = origRender'); // the wrapper is always taken off again
    // The async body rejects on the first missing acDebug hook (a TypeError); a ReferenceError for a Node name would reject too, so the rejection is read.
    return Promise.resolve(inPage(script, { __ac: { sceneManager: { renderer: { getContext: () => ({ drawingBufferWidth: 4, drawingBufferHeight: 4 }) }, render: () => undefined } }, acDebug: {} })).then(() => { throw new Error('expected a rejection'); }, (e: Error) => { expect(String(e)).not.toMatch(/is not defined/); });
  });

  it('the emerge-path probe\'s page task parses as an async script, restores every hook it installs, and reads no Node identifier', () => {
    const script = emergeTask({ settleFrames: 90, stride: 4, floor: 8, thresh: 8, maxLat: 24, maxUp: 16, turnDeg: 100, turnPerFrame: 2.5, stepM: 0.25, holdFrames: 40 });
    expect(() => new Function(`return ${script}`)).not.toThrow();
    for (const restore of ['cam.updateMatrixWorld = origUMW', 'sm.render = origRender', 'R.renderBufferDirect = origRbd']) expect(script).toContain(restore);
    return Promise.resolve(inPage(script, { __ac: { sceneManager: { renderer: { getContext: () => ({ drawingBufferWidth: 4, drawingBufferHeight: 4 }) }, render: () => undefined, camera: { parent: null } } }, acDebug: {} })).then(() => { throw new Error('expected a rejection'); }, (e: Error) => { expect(String(e)).not.toMatch(/is not defined/); });
  });

  it('a script that uses a Node identifier bare fails here with a ReferenceError (the guard works)', () => {
    expect(() => inPage(`(() => { if (CASTERS) return 1; return 0; })()`, stubWindow({ log: [] }))).toThrow(/CASTERS is not defined/);
  });
});

describe('single-rule probes hold the rule they are not testing explicitly off (review F4)', () => {
  /** Runs an in-page fragment against a stub `d` that logs every acDebug call it gets. */
  const calls = (fragment: string, then: string): string[] => {
    const log: string[] = [];
    const d = {
      setDoorwayFlood: (...a: unknown[]) => { log.push(`flood ${a.map(String).join(' ')}`); return {}; },
      setDoorClose: (...a: unknown[]) => { log.push(`close ${a.map(String).join(' ')}`); return {}; },
      setDoorwayQuery: (...a: unknown[]) => { log.push(`query ${a.map(String).join(' ')}`); return {}; },
    };
    runInNewContext(`${fragment} ${then}`, { d });
    return log;
  };
  it('rule 1 probes (rule1-diff, rule1-shots): the flood is live, rule 2 is held off, rule 1 is the toggle; restore gives all three back to the page', () => {
    expect(calls(RULE1_SWITCH_JS, 'setRule(true); setRule(false);')).toEqual([
      'flood true false', 'query false false', 'close true false',
      'flood true false', 'query false false', 'close false false',
    ]);
    expect(calls('', RESTORE_RULES_JS)).toEqual(['close null', 'query null', 'flood null']);
  });
  it('the moving / emerge probes (rule 2): the flood is live, rule 1 is held off, rule 2 is the toggle', () => {
    expect(calls(RULE2_SWITCH_JS, 'rule(true); rule(false);')).toEqual([
      'flood true false', 'close false false', 'query true false',
      'flood true false', 'close false false', 'query false false',
    ]);
  });
  it('the door-swing probe watches rule 1 alone: rule 2 held off at setup, every override given back at the end', () => {
    const run = (script: string): string[] => {
      const log: string[] = [];
      const acDebug = {
        setDoorwayFlood: (...a: unknown[]) => { log.push(`flood ${a.map(String).join(' ')}`); return {}; },
        setDoorClose: (...a: unknown[]) => { log.push(`close ${a.map(String).join(' ')}`); return {}; },
        setDoorwayQuery: (...a: unknown[]) => { log.push(`query ${a.map(String).join(' ')}`); return {}; },
      };
      runInNewContext(script, { window: { acDebug } });
      return log;
    };
    expect(run(DOOR_SWING_SETUP_SCRIPT)).toEqual(['flood true false', 'query false false', 'close true false']);
    expect(run(DOOR_SWING_RESTORE_SCRIPT)).toEqual(['close null', 'query null', 'flood null']);
  });
  it('holdOcclusionOffScript holds both rules off (and the flood when asked), and names no hook a page does not have', () => {
    const run = (flood: boolean, drop: string[] = []): string[] => {
      const log: string[] = [];
      const acDebug: Record<string, unknown> = {
        setDoorwayFlood: (...a: unknown[]) => { log.push(`flood ${a.map(String).join(' ')}`); },
        setDoorClose: (...a: unknown[]) => { log.push(`close ${a.map(String).join(' ')}`); },
        setDoorwayQuery: (...a: unknown[]) => { log.push(`query ${a.map(String).join(' ')}`); },
      };
      for (const k of drop) delete acDebug[k];
      runInNewContext(holdOcclusionOffScript(flood), { window: { acDebug } });
      return log;
    };
    expect(run(true)).toEqual(['flood false', 'close false false', 'query false false']);
    expect(run(false)).toEqual(['close false false', 'query false false']);
    expect(run(true, ['setDoorClose', 'setDoorwayQuery'])).toEqual(['flood false']);
  });
  it('the probe files use those fragments rather than their own copies (a source pin: an inline setRule would bypass the held-off rule)', () => {
    const read = (f: string): string => readFileSync(resolve(__dirname, '..', 'tools', f), 'utf8');
    for (const f of ['probe-doorway-rule1-diff.ts', 'probe-doorway-rule1-shots.ts']) {
      const t = read(f);
      expect(t, f).toContain('${RULE1_SWITCH_JS}');
      expect(t, f).toContain('${RESTORE_RULES_JS}');
      expect(t, f).not.toMatch(/const setRule = \(b\) =>/);
    }
    const mv = read('probe-doorway-moving-ab.ts');
    expect(mv.match(/\$\{RULE2_SWITCH_JS\}/g)?.length).toBe(2);
    expect(mv).not.toMatch(/const rule = \(on\) =>/);
    expect(read('probe-doorway-door-swing.ts')).toContain('DOOR_SWING_SETUP_SCRIPT');
  });
});
