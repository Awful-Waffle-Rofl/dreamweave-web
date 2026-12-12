/**
 * DreamWeave fork: the agent TEST build (`__DW_AGENT__`, owner ruling 2026-12-11).
 *
 * A DreamWeave player bundle exposes no page agent API; an agent-enabled DreamWeave TEST build, for automated live playtests on local and
 * sim shards, exists only with ACJS_AGENT_TEST_BUILD=1 at build time, and never deploys. The built-output check lives in
 * tests/verify-check-built-assets.ts; tools/agent-build-proof.sh proves it on real builds.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentBuild, agentBuildConfig, agentHtml, agentTestBuildRequested } from '../tools/lib/agent-build.ts';
import { DW_AGENT_BUILD } from '../packages/renderer/src/dreamweave/agentBuild.js';
import { agentTestApiAllowed, automationAllowed, isDreamWeave, resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { agentApiEnabled } from '../packages/renderer/src/agent/AgentApi.js';
import { guardStartTestAgent, pluginSurfacesAllowed } from '../packages/renderer/src/dreamweave/automationEntry.js';

const ROOT = resolve(__dirname, '..');
const saved = { agent: process.env.ACJS_AGENT_TEST_BUILD, overrides: process.env.VITE_ACJS_URL_OVERRIDES, edition: process.env.VITE_ACJS_EDITION };
const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
afterEach(() => {
  resetEdition();
  restore('ACJS_AGENT_TEST_BUILD', saved.agent);
  restore('VITE_ACJS_URL_OVERRIDES', saved.overrides);
  restore('VITE_ACJS_EDITION', saved.edition);
});

interface ViteConfigOut { define: Record<string, string>; plugins: unknown[] }
/** vite.config.ts's real default export (a function), called as Vite calls it. Imported by path: it is outside tsconfig's project. */
async function viteConfig(command: 'build' | 'serve', env: { edition?: string; overrides?: string; agent?: string }): Promise<ViteConfigOut> {
  restore('VITE_ACJS_EDITION', env.edition);
  restore('VITE_ACJS_URL_OVERRIDES', env.overrides);
  restore('ACJS_AGENT_TEST_BUILD', env.agent);
  const path = resolve(ROOT, 'vite.config.ts');
  const mod = (await import(/* @vite-ignore */ path)) as { default: (e: { command: string; mode: string }) => ViteConfigOut };
  return mod.default({ command, mode: command === 'build' ? 'production' : 'development' });
}
const stampOf = (c: ViteConfigOut): ((h: string) => string) => {
  const p = c.plugins.find((x) => (x as { name?: string })?.name === 'acjs-agent-html') as { transformIndexHtml: (h: string) => string } | undefined;
  expect(p, 'the acjs-agent-html plugin').toBeDefined();
  return p!.transformIndexHtml;
};
const PAGE = '<html><head><meta name="acjs-edition" content="dreamweave" /></head></html>';

describe('agentBuild (the define)', () => {
  it('upstream (webAC edition or none) always has the API: its bundle is unchanged', () => {
    for (const command of ['build', 'serve'] as const) for (const diag of [true, false]) {
      expect(agentBuild(command, 'webac', diag, {})).toBe(true);
      expect(agentBuild(command, null, diag, {})).toBe(true);
    }
  });

  it('DreamWeave: off without the flag, on only with ACJS_AGENT_TEST_BUILD=1', () => {
    expect(agentBuild('build', 'dreamweave', false, {})).toBe(false);
    expect(agentBuild('build', 'dreamweave', true, { VITE_ACJS_URL_OVERRIDES: '1' })).toBe(false);
    expect(agentBuild('serve', 'dreamweave', true, {})).toBe(false);
    expect(agentBuild('build', 'dreamweave', true, { ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_URL_OVERRIDES: '1' })).toBe(true);
    expect(agentBuild('serve', 'dreamweave', true, { ACJS_AGENT_TEST_BUILD: '1' })).toBe(true);
    // Only the exact value counts, and the VITE_-prefixed spelling (which client code could read) does nothing.
    for (const v of ['0', 'true', '', ' 1']) expect(agentTestBuildRequested({ ACJS_AGENT_TEST_BUILD: v })).toBe(false);
    expect(agentBuild('build', 'dreamweave', true, { VITE_ACJS_AGENT_TEST_BUILD: '1' })).toBe(false);
  });

  it('the flag on a DreamWeave production build without diagnostics throws', () => {
    expect(() => agentBuild('build', 'dreamweave', false, { ACJS_AGENT_TEST_BUILD: '1' })).toThrow(/ACJS_AGENT_TEST_BUILD=1/);
  });

  it('the define, and the page stamp (DreamWeave pages only)', () => {
    expect(agentBuildConfig(false).define.__DW_AGENT__).toBe('false');
    expect(agentBuildConfig(true).define.__DW_AGENT__).toBe('true');
    expect(agentHtml(PAGE, 'dreamweave', false)).toContain('<meta name="acjs-agent" content="off" />');
    expect(agentHtml(PAGE, 'dreamweave', true)).toContain('<meta name="acjs-agent" content="on" />');
    expect(agentHtml(PAGE, 'webac', true)).toBe(PAGE);
    expect(agentHtml(PAGE, null, false)).toBe(PAGE);
    expect(() => agentHtml('<html></html>', 'dreamweave', false)).toThrow(/no <\/head>/);
  });
});

describe('vite.config.ts wiring (its real default export)', () => {
  it('the player build: __DW_AGENT__ false and the page stamped off', async () => {
    for (const [command, env] of [['build', { edition: 'dreamweave' }], ['build', { edition: 'dreamweave', overrides: '1' }], ['serve', { edition: 'dreamweave' }]] as const) {
      const c = await viteConfig(command, env);
      expect(c.define.__DW_AGENT__, `${command} ${JSON.stringify(env)}`).toBe('false');
      expect(stampOf(c)(PAGE)).toContain('<meta name="acjs-agent" content="off" />');
    }
  });

  it('the test build (flag + URL overrides): __DW_AGENT__ true and the page stamped on, in build and serve', async () => {
    for (const command of ['build', 'serve'] as const) {
      const c = await viteConfig(command, { edition: 'dreamweave', overrides: '1', agent: '1' });
      expect(c.define.__DW_AGENT__, command).toBe('true');
      expect(stampOf(c)(PAGE)).toContain('<meta name="acjs-agent" content="on" />');
    }
  });

  it('the flag on a DreamWeave production build (no URL overrides) refuses to configure', async () => {
    await expect(viteConfig('build', { edition: 'dreamweave', agent: '1' })).rejects.toThrow(/ACJS_AGENT_TEST_BUILD=1/);
  });

  it('an upstream build: __DW_AGENT__ true and its page unstamped', async () => {
    for (const edition of ['webac', undefined]) {
      const c = await viteConfig('build', { edition });
      expect(c.define.__DW_AGENT__).toBe('true');
      expect(stampOf(c)(PAGE)).toBe(PAGE);
    }
  });

  it('the image build copies the new lib file and refuses a DreamWeave bundle that is not stamped acjs-agent off, after vite build', () => {
    const d = readFileSync(resolve(ROOT, 'deploy/web/Dockerfile'), 'utf8');
    expect(d).toContain('COPY tools/lib/agent-build.ts ./tools/lib/agent-build.ts');
    const build = d.indexOf('npx vite build');
    const guard = d.indexOf(`RUN if [ "$EDITION" = "dreamweave" ] && ! grep -q '<meta name="acjs-agent" content="off"' dist/web/index.html; then`);
    expect(build).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(build);
    const instructions = d.split('\n').filter((l) => !/^\s*#/.test(l));
    expect(instructions.filter((l) => l.includes('ACJS_AGENT_TEST_BUILD'))).toEqual([]);
  });
});

describe('build-web-release refuses an agent test build', () => {
  it('a DreamWeave bundle stamped acjs-agent on or missing is refused; stamped off it is taken', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dw-agent-rel-'));
    try {
      const run = (agent: boolean | null, tag: string) => {
        const dist = join(tmp, `dist-${tag}`);
        mkdirSync(join(dist, 'assets'), { recursive: true });
        writeFileSync(join(dist, 'assets', 'a.js'), '//');
        const base = '<html><head><meta name="acjs-edition" content="dreamweave" /><meta name="acjs-diag" content="off" /></head><body></body></html>';
        writeFileSync(join(dist, 'index.html'), agent === null ? base : agentHtml(base, 'dreamweave', agent));
        return spawnSync('node', [resolve(ROOT, 'tools/build-web-release.mjs'), '--dist', dist, '--site', resolve(ROOT, 'deploy/web/site-dreamweave'),
          '--out', join(tmp, `out-${tag}`), '--build', `b-${tag}`, '--env', resolve(ROOT, 'deploy/web/env/dreamweave.json')],
          { env: { PATH: process.env.PATH ?? '', HOME: tmp }, encoding: 'utf8' });
      };
      const on = run(true, 'on');
      expect(on.status).toBe(2);
      expect(on.stderr).toContain('acjs-agent=on');
      const none = run(null, 'none');
      expect(none.status).toBe(2);
      expect(none.stderr).toContain('acjs-agent=(none)');
      expect(run(false, 'off').status).toBe(0);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('the runtime switch (what the page code receives)', () => {
  it('the define is absent under vitest: DW_AGENT_BUILD is false (fails closed) and a DreamWeave page exposes nothing', () => {
    expect(DW_AGENT_BUILD).toBe(false);
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(agentTestApiAllowed()).toBe(false);
    expect(agentApiEnabled('?agent')).toBe(false);
  });

  it('a test build on a DreamWeave page: ?agent is on, automation and the plugin surfaces stay off', () => {
    setEdition({ edition: 'dreamweave', features: { automation: true } });
    expect(isDreamWeave()).toBe(true);
    expect(agentTestApiAllowed(true)).toBe(true);
    expect(agentApiEnabled('?agent', true)).toBe(true);
    expect(agentApiEnabled('?x=1&agent=1', true)).toBe(true);
    expect(agentApiEnabled('?x=1', true)).toBe(false);
    expect(automationAllowed()).toBe(false);
    expect(pluginSurfacesAllowed()).toBe(false);
  });

  it('the test-build switch needs the DreamWeave edition and the build constant together', () => {
    setEdition({ edition: 'webac', features: { automation: false } });
    expect(agentTestApiAllowed(true)).toBe(false); // upstream's own switch is the one that governs there
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(agentTestApiAllowed(false)).toBe(false);
  });

  it('guardStartTestAgent calls start(true) only while the test build is allowed', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const calls: boolean[] = [];
    guardStartTestAgent((x) => calls.push(x), false)();
    expect(calls).toEqual([]);
    guardStartTestAgent((x) => calls.push(x), true)();
    expect(calls).toEqual([true]);
    setEdition({ edition: 'webac', features: { automation: true } });
    guardStartTestAgent((x) => calls.push(x), true)();
    expect(calls).toEqual([true]);
  });
});
