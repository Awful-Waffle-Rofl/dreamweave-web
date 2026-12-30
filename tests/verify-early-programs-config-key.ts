/**
 * DreamWeave fork: the early shader programs' deployment kill switch (dreamweave/acgl2/earlyPrograms.ts), config.json `"earlyPrograms": false` (the shape of `shadowIndoorSkip`). Off, no program is linked ahead
 * for any player of that deployment; absent, the code default decides. The env file is baked into the image, so the switch that needs no rebuild is
 * the container's ACJS_EARLY_PROGRAMS=0.
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `false`.
 * - The release builder and the Caddy image's entrypoint write it from an env file that says so, and agree. The entrypoint also writes it for ACJS_EARLY_PROGRAMS=0;
 *   no other variable or value does.
 * - The flag rides setEdition; the chain config -> setEdition -> earlyProgramsOn is run here.
 * - The committed env files do not carry it.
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

describe('config.json earlyPrograms', () => {
  it('RuntimeConfig: the DreamWeave edition reads exactly false; anything else, and the upstream edition, leave the key absent', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave', earlyPrograms: false }, '', false).earlyPrograms).toBe(false);
    for (const bad of [true, 0, 'false', null, 'off', undefined]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', earlyPrograms: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('earlyPrograms');
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('earlyPrograms');
    expect(resolveRuntimeConfig({ edition: 'webac', earlyPrograms: false }, '', false)).not.toHaveProperty('earlyPrograms');
    expect(resolveRuntimeConfig({ earlyPrograms: false }, '', false)).not.toHaveProperty('earlyPrograms');
  });

  it('the release builder writes it only for a DreamWeave env file that says false', () => {
    const base = readJson('deploy/web/env/dreamweave.json');
    expect(buildConfig({ ...base, earlyPrograms: false }).earlyPrograms).toBe(false);
    for (const v of [true, 'false', 0, null]) expect(buildConfig({ ...base, earlyPrograms: v }), JSON.stringify(v)).not.toHaveProperty('earlyPrograms');
    expect(buildConfig(base)).not.toHaveProperty('earlyPrograms');
    expect(buildConfig({ ...readJson('deploy/web/env/production.json'), earlyPrograms: false })).not.toHaveProperty('earlyPrograms');
  });

  it('no committed env file carries it: every deployment keeps the code default until an env file says false', () => {
    for (const f of ENV_FILES) expect(readJson(`deploy/web/env/${f}.json`), f).not.toHaveProperty('earlyPrograms');
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-earlyprograms-cfg-')); });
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

    it('an env file saying "earlyPrograms": false writes it, identical to the static release; the committed env files and a stray variable never do', () => {
      const off = run({ ACJS_ENV: 'dw-off' }, envDirWith('dw-off', { earlyPrograms: false }));
      expect(off.config.earlyPrograms).toBe(false);
      expect(off.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), earlyPrograms: false }));
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name }).config, name).not.toHaveProperty('earlyPrograms');
      expect(run({ ACJS_ENV: 'dreamweave', EARLY_PROGRAMS_OFF: '1' }).config).not.toHaveProperty('earlyPrograms');
      // true is not the kill switch
      expect(run({ ACJS_ENV: 'dw-on' }, envDirWith('dw-on', { earlyPrograms: true })).config).not.toHaveProperty('earlyPrograms');
    });

    it('it composes with the sibling switch: both keys are written when the env file says earlyPrograms false and telemetry true', () => {
      const both = run({ ACJS_ENV: 'dw-both' }, envDirWith('dw-both', { earlyPrograms: false, telemetry: true }));
      expect([both.config.earlyPrograms, both.config.telemetry]).toEqual([false, true]);
      expect(both.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), earlyPrograms: false, telemetry: true }));
    });

    it('ACJS_EARLY_PROGRAMS=0 writes it with no env file key; any other value changes nothing, and the env file key still works beside it', () => {
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name, ACJS_EARLY_PROGRAMS: '0' }).config.earlyPrograms, name).toBe(false);
      for (const v of ['1', '', 'false', 'off', '00']) expect(run({ ACJS_ENV: 'dreamweave', ACJS_EARLY_PROGRAMS: v }).config, `value "${v}"`).not.toHaveProperty('earlyPrograms');
      expect(run({ ACJS_ENV: 'dw-off1', ACJS_EARLY_PROGRAMS: '1' }, envDirWith('dw-off1', { earlyPrograms: false })).config.earlyPrograms).toBe(false);
    });
  });
});

describe('the real page switch and the config.json kill switch (a fresh module per case: pagePerfSwitch caches its first answer)', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });
  const load = async (search: string, edition = 'dreamweave', urlOverrides = false) => {
    vi.resetModules();
    vi.stubEnv('VITE_ACJS_EDITION', edition); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', urlOverrides ? '1' : '');
    vi.stubGlobal('location', { search });
    return {
      m: await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js'),
      ed: await import('../packages/renderer/src/dreamweave/edition.js'),
      rc: await import('../packages/renderer/src/config/RuntimeConfig.js'),
    };
  };

  it('no config key: the code default in DreamWeave, off upstream, and `?earlyprograms=0` is a player\'s kill switch', async () => {
    const d = await load('');
    expect(d.m.earlyProgramsOn()).toBe(d.m.EARLY_PROGRAMS_DREAMWEAVE_DEFAULT);
    expect((await load('', 'webac')).m.earlyProgramsOn()).toBe(false);
    expect((await load('?earlyprograms=0')).m.earlyProgramsOn()).toBe(false);
  });

  it('config.json "earlyPrograms": false turns it off for everyone, `?earlyprograms=1` included; resetEdition releases it', async () => {
    const { m, ed, rc } = await load('?earlyprograms=1', 'dreamweave', true);
    ed.setEdition(rc.resolveRuntimeConfig({ edition: 'dreamweave', earlyPrograms: false }, '', false));
    expect(m.earlyProgramsOn()).toBe(false);
    ed.resetEdition();
    expect(m.earlyProgramsOn()).toBe(true);
  });

  it('setEdition honours the key only in the DreamWeave edition', async () => {
    const { ed } = await load('');
    ed.setEdition({ edition: 'webac', features: { automation: true }, earlyPrograms: false });
    expect(ed.earlyProgramsConfigOff()).toBe(false);
    ed.setEdition({ edition: 'dreamweave', features: { automation: false }, earlyPrograms: false });
    expect(ed.earlyProgramsConfigOff()).toBe(true);
  });
});
