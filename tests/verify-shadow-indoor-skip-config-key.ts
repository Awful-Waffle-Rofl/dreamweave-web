/**
 * DreamWeave fork: the indoor sun-shadow skip's deployment kill switch, config.json `"shadowIndoorSkip": false` (the shape of `"backdropClip": false`, `"doorwayPlanes": false` and
 * `"terrainCull": false`). Off, the skip (dreamweave/gfx/shadows/indoorSkip.ts) stands down for every player of that deployment with no rebuild; the sun pass then runs on every
 * frame the preset asks for it, as before the skip existed.
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `false`.
 * - The release builder and the Caddy image's entrypoint write it only from an env file that says so, never from an ambient variable, and agree.
 * - The flag rides setEdition (dreamweave/edition.ts); the chain config -> setEdition -> shadowIndoorSkipOn is run here, not source-scanned.
 * - The committed env files do not carry it (the skip stays on in every deployment until someone writes it).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildConfig } from '../tools/lib/web-release.mjs';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';

const ROOT = resolve(__dirname, '..');
const readJson = (rel: string) => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));
const ENV_FILES = ['dreamweave', 'dreamweave-stage', 'production'];

describe('config.json shadowIndoorSkip', () => {
  it('RuntimeConfig: the DreamWeave edition reads exactly false; anything else, and the upstream edition, leave the key absent', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave', shadowIndoorSkip: false }, '', false).shadowIndoorSkip).toBe(false);
    for (const bad of [true, 0, 'false', null, 'off', undefined]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', shadowIndoorSkip: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('shadowIndoorSkip');
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('shadowIndoorSkip');
    expect(resolveRuntimeConfig({ edition: 'webac', shadowIndoorSkip: false }, '', false)).not.toHaveProperty('shadowIndoorSkip');
    expect(resolveRuntimeConfig({ shadowIndoorSkip: false }, '', false)).not.toHaveProperty('shadowIndoorSkip');
  });

  it('the release builder writes it only for a DreamWeave env file that says false', () => {
    const base = readJson('deploy/web/env/dreamweave.json');
    expect(buildConfig({ ...base, shadowIndoorSkip: false }).shadowIndoorSkip).toBe(false);
    for (const v of [true, 'false', 0, null]) expect(buildConfig({ ...base, shadowIndoorSkip: v }), JSON.stringify(v)).not.toHaveProperty('shadowIndoorSkip');
    expect(buildConfig(base)).not.toHaveProperty('shadowIndoorSkip');
    expect(buildConfig({ ...readJson('deploy/web/env/production.json'), shadowIndoorSkip: false })).not.toHaveProperty('shadowIndoorSkip');
  });

  it('no committed env file carries it: every deployment keeps the skip on until an env file says false', () => {
    for (const f of ENV_FILES) expect(readJson(`deploy/web/env/${f}.json`), f).not.toHaveProperty('shadowIndoorSkip');
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-shadowskip-cfg-')); });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const run = (extra: Record<string, string>, envDir = resolve(ROOT, 'deploy/web/env')) => {
      const srv = mkdtempSync(join(dir, 'srv-'));
      const script = readFileSync(resolve(ROOT, 'deploy/web/entrypoint.sh'), 'utf8')
        .replaceAll('/srv/', `${srv}/`)
        .replace(/^exec caddy.*$/m, `printf "%s" "$ACJS_CSP" > "${srv}/csp.txt"`);
      const ep = join(srv, 'ep.sh');
      writeFileSync(ep, script);
      execFileSync('sh', [ep], { env: { PATH: process.env.PATH ?? '', ACJS_ENV_DIR: envDir, ...extra }, stdio: 'pipe' });
      return { config: JSON.parse(readFileSync(join(srv, 'config.json'), 'utf8')), raw: readFileSync(join(srv, 'config.json'), 'utf8') };
    };
    const envDirWith = (name: string, patch: Record<string, unknown>): string => {
      const d = mkdtempSync(join(dir, 'env-'));
      writeFileSync(join(d, `${name}.json`), JSON.stringify({ ...readJson('deploy/web/env/dreamweave.json'), ...patch }, null, 2) + '\n');
      return d;
    };

    it('an env file saying "shadowIndoorSkip": false writes it, identical to the static release; the committed env files and an ambient variable never do', () => {
      const off = run({ ACJS_ENV: 'dw-off' }, envDirWith('dw-off', { shadowIndoorSkip: false }));
      expect(off.config.shadowIndoorSkip).toBe(false);
      expect(off.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), shadowIndoorSkip: false }));
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name }).config, name).not.toHaveProperty('shadowIndoorSkip');
      expect(run({ ACJS_ENV: 'dreamweave', SHADOW_INDOOR_SKIP_OFF: '1', ACJS_SHADOW_INDOOR_SKIP: '0' }).config).not.toHaveProperty('shadowIndoorSkip');
      // true is not the kill switch
      expect(run({ ACJS_ENV: 'dw-on' }, envDirWith('dw-on', { shadowIndoorSkip: true })).config).not.toHaveProperty('shadowIndoorSkip');
    });

    it('it composes with the sibling kill switches: both keys are written when the env file says false for both', () => {
      const both = run({ ACJS_ENV: 'dw-both' }, envDirWith('dw-both', { shadowIndoorSkip: false, backdropClip: false }));
      expect([both.config.shadowIndoorSkip, both.config.backdropClip]).toEqual([false, false]);
      expect(both.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), shadowIndoorSkip: false, backdropClip: false }));
    });
  });
});

describe('the real page switch and the config.json kill switch (a fresh module per case: pagePerfSwitch caches its first answer)', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });
  const read = async (search: string, edition = 'dreamweave', config: Record<string, unknown> | null = null, urlOverrides = false): Promise<boolean> => {
    vi.resetModules();
    vi.stubEnv('VITE_ACJS_EDITION', edition); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', urlOverrides ? '1' : '');
    vi.stubGlobal('location', { search });
    const m = await import('../packages/renderer/src/dreamweave/gfx/shadows/indoorSkip.js');
    if (config) {
      const ed = await import('../packages/renderer/src/dreamweave/edition.js');
      const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
      ed.setEdition(rc.resolveRuntimeConfig(config, '', false)); // the chain main.ts runs: config.json -> resolveRuntimeConfig -> setEdition
    }
    return m.shadowIndoorSkipOn();
  };

  it('the DreamWeave default is on (a constant a test can pin); no switch: on in the DreamWeave edition, off upstream; `=0` is the kill switch on every build', async () => {
    const m = await import('../packages/renderer/src/dreamweave/gfx/shadows/indoorSkip.js');
    expect(m.SHADOW_INDOOR_SKIP_DREAMWEAVE_DEFAULT).toBe(true);
    expect(await read('')).toBe(true);
    expect(await read('', 'webac')).toBe(false);
    for (const urlOverrides of [false, true]) expect(await read('?shadowindoorskip=0', 'dreamweave', null, urlOverrides)).toBe(false);
  });

  it('`=1` is honoured only where URL overrides are on: it is how the upstream edition gets the skip, and a production build ignores it', async () => {
    expect(await read('?shadowindoorskip=1', 'webac', null, true)).toBe(true);
    expect(await read('?shadowindoorskip=1', 'webac', null, false)).toBe(false);
  });

  it('config.json "shadowIndoorSkip": false turns the skip off for everyone (it beats ?shadowindoorskip=1); a config without the key, or a non-false value, changes nothing; resetEdition releases it', async () => {
    expect(await read('', 'dreamweave', { edition: 'dreamweave', shadowIndoorSkip: false })).toBe(false);
    expect(await read('?shadowindoorskip=1', 'dreamweave', { edition: 'dreamweave', shadowIndoorSkip: false }, true)).toBe(false);
    expect(await read('', 'dreamweave', { edition: 'dreamweave' })).toBe(true);
    expect(await read('', 'dreamweave', { edition: 'dreamweave', shadowIndoorSkip: true })).toBe(true);
    vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '' });
    const m = await import('../packages/renderer/src/dreamweave/gfx/shadows/indoorSkip.js');
    const ed = await import('../packages/renderer/src/dreamweave/edition.js');
    const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
    ed.setEdition(rc.resolveRuntimeConfig({ edition: 'dreamweave', shadowIndoorSkip: false }, '', false));
    expect(m.shadowIndoorSkipOn()).toBe(false);
    ed.resetEdition();
    expect(m.shadowIndoorSkipOn()).toBe(true);
  });

  it('setEdition honours the key only in the DreamWeave edition: a webac config with the key leaves the kill switch off', async () => {
    vi.resetModules();
    const ed = await import('../packages/renderer/src/dreamweave/edition.js');
    ed.setEdition({ edition: 'webac', features: { automation: true }, shadowIndoorSkip: false });
    expect(ed.shadowIndoorSkipConfigOff()).toBe(false);
    ed.setEdition({ edition: 'dreamweave', features: { automation: false }, shadowIndoorSkip: false });
    expect(ed.shadowIndoorSkipConfigOff()).toBe(true);
    ed.resetEdition();
    expect(ed.shadowIndoorSkipConfigOff()).toBe(false);
  });

  it('the shadow pass follows it: ShadowFrame with the real page switch skips an indoor frame by default and draws it under the config kill switch', async () => {
    vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '' });
    const pass = await import('../packages/renderer/src/dreamweave/gfx/shadows/pass.js');
    const ed = await import('../packages/renderer/src/dreamweave/edition.js');
    const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
    const on = new pass.ShadowFrame();
    expect(on.report().indoorSkip).toBe(true);
    ed.setEdition(rc.resolveRuntimeConfig({ edition: 'dreamweave', shadowIndoorSkip: false }, '', false));
    expect(on.report().indoorSkip).toBe(false);
  });
});
