/**
 * DreamWeave fork: the diagnostics build define (`__DW_DIAG__`, packages/renderer/src/dreamweave/diagBuild.ts, set by
 * vite.config.ts through tools/lib/diag-build.ts).
 *
 * The dev server and a URL-overrides (probe) build keep the debug and diagnostics code; the deployed DreamWeave
 * build drops it, with console.log / info / debug (warn and error always stay). An upstream build is unchanged.
 * Where the define is absent (this test runner, tsx tools) the code stays.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentHtml } from '../tools/lib/agent-build.ts';
import { diagBuild, diagBuildConfig, diagHtml, STRIPPED_CONSOLE_CALLS } from '../tools/lib/diag-build.ts';
import { DW_DIAG_BUILD } from '../packages/renderer/src/dreamweave/diagBuild.js';
import { debugGlobalsEnabled, exposeDebugGlobal, setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';
import { debugToolsEnabled } from '../packages/renderer/src/utils/debugTools.js';

const ROOT = resolve(__dirname, '..');
const saved = { overrides: process.env.VITE_ACJS_URL_OVERRIDES, edition: process.env.VITE_ACJS_EDITION };
const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
afterEach(() => {
  setDebugGlobalsEnabledForTest(null);
  restore('VITE_ACJS_URL_OVERRIDES', saved.overrides);
  restore('VITE_ACJS_EDITION', saved.edition);
});

interface ViteConfigOut { define: Record<string, string>; esbuild?: { pure?: string[] }; plugins: unknown[] }
/** vite.config.ts's real default export (a function), called as Vite calls it. Imported by path: it is outside tsconfig's project. */
async function viteConfig(command: 'build' | 'serve', env: { edition?: string; overrides?: string }): Promise<ViteConfigOut> {
  restore('VITE_ACJS_EDITION', env.edition);
  restore('VITE_ACJS_URL_OVERRIDES', env.overrides);
  const path = resolve(ROOT, 'vite.config.ts');
  const mod = (await import(/* @vite-ignore */ path)) as { default: (e: { command: string; mode: string }) => ViteConfigOut };
  return mod.default({ command, mode: command === 'build' ? 'production' : 'development' });
}

describe('vite.config.ts wiring (its real default export)', () => {
  it('the deployed DreamWeave build: __DW_DIAG__ false and the console calls dropped', async () => {
    const c = await viteConfig('build', { edition: 'dreamweave' });
    expect(c.define.__DW_DIAG__).toBe('false');
    expect([...(c.esbuild?.pure ?? [])].sort()).toEqual(['console.debug', 'console.info', 'console.log']);
    // And its index.html is stamped off (what tools/build-web-release.mjs checks).
    const stamp = c.plugins.find((p) => (p as { name?: string })?.name === 'acjs-diag-html') as { transformIndexHtml: (h: string) => string } | undefined;
    expect(stamp, 'the acjs-diag-html plugin').toBeDefined();
    expect(stamp!.transformIndexHtml('<html><head></head></html>')).toContain('<meta name="acjs-diag" content="off" />');
  });

  it('a URL-overrides build, an upstream build and the dev server: __DW_DIAG__ true and no esbuild key', async () => {
    for (const [command, env] of [['build', { edition: 'dreamweave', overrides: '1' }], ['build', { edition: 'webac' }], ['build', {}], ['serve', { edition: 'dreamweave' }]] as const) {
      const c = await viteConfig(command, env);
      expect(c.define.__DW_DIAG__, `${command} ${JSON.stringify(env)}`).toBe('true');
      expect(c.esbuild, `${command} ${JSON.stringify(env)}`).toBeUndefined();
    }
  });

  it('the image build refuses a DreamWeave bundle that is not stamped acjs-diag off, right after vite build', () => {
    const d = readFileSync(resolve(ROOT, 'deploy/web/Dockerfile'), 'utf8');
    const build = d.indexOf('npx vite build');
    const guard = d.indexOf(`RUN if [ "$EDITION" = "dreamweave" ] && ! grep -q '<meta name="acjs-diag" content="off"' dist/web/index.html; then`);
    expect(build).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(build);
    expect(d.slice(guard, d.indexOf('\n', d.indexOf('fi', guard)))).toContain('exit 1; fi');
  });

  it('the image build line sets the edition and never VITE_ACJS_URL_OVERRIDES', () => {
    const instructions = readFileSync(resolve(ROOT, 'deploy/web/Dockerfile'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l));
    // Not in the build line, nor as an ENV or ARG the build line would inherit.
    expect(instructions.filter((l) => l.includes('VITE_ACJS_URL_OVERRIDES'))).toEqual([]);
    const lines = instructions.filter((l) => /^RUN .*vite build/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).toContain('VITE_ACJS_EDITION="$EDITION"');
      expect(l).not.toContain('VITE_ACJS_URL_OVERRIDES');
    }
  });
});

describe('the acjs-diag stamp and the release refusal', () => {
  const page = '<html><head><title>x</title><meta name="acjs-edition" content="dreamweave" /></head><body></body></html>';

  it('a DreamWeave page is stamped on or off; an upstream page is unchanged', () => {
    expect(diagHtml(page, 'dreamweave', false)).toContain('<meta name="acjs-diag" content="off" />');
    expect(diagHtml(page, 'dreamweave', true)).toContain('<meta name="acjs-diag" content="on" />');
    expect(diagHtml(page, 'webac', true)).toBe(page);
    expect(diagHtml(page, null, false)).toBe(page);
    expect(() => diagHtml('<html><body></body></html>', 'dreamweave', false)).toThrow(/no <\/head>/);
  });

  it('build-web-release refuses a DreamWeave bundle stamped on, and takes one stamped off', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dw-diag-rel-'));
    try {
      const run = (diag: boolean | null, tag: string) => {
        const dist = join(tmp, `dist-${tag}`);
        mkdirSync(join(dist, 'assets'), { recursive: true });
        writeFileSync(join(dist, 'assets', 'a.js'), '//');
        writeFileSync(join(dist, 'index.html'), agentHtml(diag === null ? page : diagHtml(page, 'dreamweave', diag), 'dreamweave', false));
        const r = spawnSync('node', [resolve(ROOT, 'tools/build-web-release.mjs'), '--dist', dist, '--site', resolve(ROOT, 'deploy/web/site-dreamweave'),
          '--out', join(tmp, `out-${tag}`), '--build', `b-${tag}`, '--env', resolve(ROOT, 'deploy/web/env/dreamweave.json')],
          { env: { PATH: process.env.PATH ?? '', HOME: tmp }, encoding: 'utf8' });
        return r;
      };
      const on = run(true, 'on');
      expect(on.status).toBe(2);
      expect(on.stderr).toContain('acjs-diag=on');
      expect(run(false, 'off').status).toBe(0);
      // No stamp at all (a bundle built before the stamp existed): refused, fail closed.
      const none = run(null, 'none');
      expect(none.status).toBe(2);
      expect(none.stderr).toContain('acjs-diag=(none)');
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});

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
