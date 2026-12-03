/**
 * DreamWeave fork: the diagnostics build define (`__DW_DIAG__`, packages/renderer/src/dreamweave/diagBuild.ts, set by
 * vite.config.ts through tools/lib/diag-build.ts).
 *
 * The dev server and a URL-overrides (probe) build keep the debug and diagnostics code; the deployed DreamWeave
 * build drops it, with console.log / info / debug (warn and error always stay). An upstream build is unchanged.
 * Where the define is absent (this test runner, tsx tools) the code stays.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { diagBuild, diagBuildConfig, STRIPPED_CONSOLE_CALLS } from '../tools/lib/diag-build.ts';
import { DW_DIAG_BUILD } from '../packages/renderer/src/dreamweave/diagBuild.js';
import { debugGlobalsEnabled, exposeDebugGlobal, setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';
import { debugToolsEnabled } from '../packages/renderer/src/utils/debugTools.js';

afterEach(() => setDebugGlobalsEnabledForTest(null));

describe('diagBuild', () => {
  it('keeps diagnostics for the dev server and a URL-overrides build, not for the deployed DreamWeave build', () => {
    expect(diagBuild('serve', 'dreamweave', {})).toBe(true);
    expect(diagBuild('build', 'dreamweave', { VITE_ACJS_URL_OVERRIDES: '1' })).toBe(true);
    expect(diagBuild('build', 'dreamweave', {})).toBe(false);
    expect(diagBuild('build', 'dreamweave', { VITE_ACJS_URL_OVERRIDES: '0' })).toBe(false);
  });

  it('an upstream build (webAC edition or none) always keeps them: its bundle is unchanged', () => {
    expect(diagBuild('build', 'webac', {})).toBe(true);
    expect(diagBuild('build', null, {})).toBe(true);
    expect(diagBuild('serve', null, {})).toBe(true);
  });

  it('without diagnostics: __DW_DIAG__ false and console.log / info / debug dropped, never warn or error', () => {
    const off = diagBuildConfig(false);
    expect(off.define.__DW_DIAG__).toBe('false');
    expect([...(off.esbuild?.pure ?? [])].sort()).toEqual(['console.debug', 'console.info', 'console.log']);
    for (const kept of ['console.warn', 'console.error']) expect(STRIPPED_CONSOLE_CALLS).not.toContain(kept);
  });

  it('with diagnostics: __DW_DIAG__ true and no esbuild options at all (the config is as before)', () => {
    const on = diagBuildConfig(true);
    expect(on.define.__DW_DIAG__).toBe('true');
    expect(on.esbuild).toBeNull();
  });

  it('with no define (tests, tsx tools) the debug code stays: the debug globals gate still decides', () => {
    expect(DW_DIAG_BUILD).toBe(true);
    const target: Record<string, unknown> = {};
    setDebugGlobalsEnabledForTest(true);
    expect(debugGlobalsEnabled()).toBe(true);
    expect(exposeDebugGlobal('__x', 1, target)).toBe(true);
    expect(target.__x).toBe(1);
    setDebugGlobalsEnabledForTest(false);
    expect(debugGlobalsEnabled()).toBe(false);
    expect(exposeDebugGlobal('__y', 2, target)).toBe(false);
    expect(debugToolsEnabled(true, '')).toBe(true);
  });
});
