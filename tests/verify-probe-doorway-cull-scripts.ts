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
import {
  ACTIVE_PRESET_SCRIPT, AFTER_ROW_SCRIPT, READ_AB_LOG_SCRIPT, REMOVE_NULL_DRAWS_SCRIPT, RESET_AB_LOG_SCRIPT, RESTORE_PAGE_SCRIPT, abSetScript, freezeTimeScript,
  hookCheckScript, presetScript,
} from '../tools/lib/doorway-cull-ab-scripts.ts';

interface Calls { log: string[] }

/** A page with every hook the probe reads; `drop` removes acDebug members to exercise the refusal paths. */
function stubWindow(c: Calls, drop: string[] = []): Record<string, unknown> {
  const stats = { furnitureCulled: 3, objectPartsCulled: 4 };
  const acDebug: Record<string, unknown> = {
    setDoorwayRectCull: (b: boolean) => { c.log.push(`cull ${b}`); return stats; },
    setCullCasters: (b?: boolean) => { c.log.push(`casters ${b}`); return { on: b, ...stats }; },
    setPlayerYaw: () => undefined,
    freezeTimeOfDay: (t: number | null) => { c.log.push(`time ${t}`); },
  };
  for (const d of drop) delete acDebug[d];
  return {
    acDebug,
    __ac: {
      sceneManager: { indoorView: null },
      gfx: { setPreset: (p: string) => { c.log.push(`preset ${p}`); }, get: () => ({ active: 'high' }) },
      gfxDebug: { set: (k: string, v: unknown) => { c.log.push(`gfxDebug ${k} ${String(v)}`); } },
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
      c.log.length = 0;
      set(true); set(false);
      if (casters) {
        expect(c.log).toEqual(['casters true', 'casters false']);
        expect(win.__abLog).toEqual([{ on: true, culled: 7 }, { on: false, culled: 7 }]);
        expect(inPage(READ_AB_LOG_SCRIPT, win)).toEqual(win.__abLog);
        inPage(RESET_AB_LOG_SCRIPT, win);
        expect(win.__abLog).toEqual([]);
      } else {
        expect(c.log).toEqual(['cull true', 'cull false']);
      }
    });
  }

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
    expect(c.log).toEqual(['cull true', 'casters true', 'time null']);
  });

  it('the probe evaluates only builder output: no template literal is passed to page.evaluate in tools/probe-doorway-cull-ab.ts', () => {
    const src = readFileSync(resolve(__dirname, '../tools/probe-doorway-cull-ab.ts'), 'utf8');
    expect(src.match(/page\.evaluate\(\s*`/g)).toBeNull();
    expect(src.match(/page\.evaluate\(\s*'/g)).toBeNull();
  });

  it('a script that uses a Node identifier bare fails here with a ReferenceError (the guard works)', () => {
    expect(() => inPage(`(() => { if (CASTERS) return 1; return 0; })()`, stubWindow({ log: [] }))).toThrow(/CASTERS is not defined/);
  });
});
