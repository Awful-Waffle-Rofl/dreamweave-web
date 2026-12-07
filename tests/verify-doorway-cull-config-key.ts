/**
 * DreamWeave fork: the doorway cull's deployment kill switch, config.json `"doorwayCull": false` (review F5 of the default flip).
 * Off, the whole cull (the union cull, the doorway walk, rule 1 and rule 2) stands down for every player of that deployment with no rebuild.
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `false`.
 * - The release builder and the Caddy image's entrypoint write it only from an env file that says so, never from an ambient variable, and agree.
 * - main.ts hands the loaded config to setDoorwayCullConfig, right after setEdition (source pin; the behaviour of the setter is in verify-perf-doorway-occlusion.ts).
 * - The committed env files do not carry it (the cull stays on in every deployment until someone writes it).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildConfig } from '../tools/lib/web-release.mjs';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';

const ROOT = resolve(__dirname, '..');
const readJson = (rel: string) => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));
const ENV_FILES = ['dreamweave', 'dreamweave-stage', 'production'];

describe('config.json doorwayCull', () => {
  it('RuntimeConfig: the DreamWeave edition reads exactly false; anything else, and the upstream edition, leave the key absent', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave', doorwayCull: false }, '', false).doorwayCull).toBe(false);
    for (const bad of [true, 0, 'false', null, 'off', undefined]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', doorwayCull: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('doorwayCull');
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('doorwayCull');
    expect(resolveRuntimeConfig({ edition: 'webac', doorwayCull: false }, '', false)).not.toHaveProperty('doorwayCull');
    expect(resolveRuntimeConfig({ doorwayCull: false }, '', false)).not.toHaveProperty('doorwayCull');
  });

  it('the release builder writes it only for a DreamWeave env file that says false', () => {
    const base = readJson('deploy/web/env/dreamweave.json');
    expect(buildConfig({ ...base, doorwayCull: false }).doorwayCull).toBe(false);
    for (const v of [true, 'false', 0, null]) expect(buildConfig({ ...base, doorwayCull: v }), JSON.stringify(v)).not.toHaveProperty('doorwayCull');
    expect(buildConfig(base)).not.toHaveProperty('doorwayCull');
    expect(buildConfig({ ...readJson('deploy/web/env/production.json'), doorwayCull: false })).not.toHaveProperty('doorwayCull');
  });

  it('no committed env file carries it: every deployment keeps the cull on until an env file says false', () => {
    for (const f of ENV_FILES) expect(readJson(`deploy/web/env/${f}.json`), f).not.toHaveProperty('doorwayCull');
  });

  it('main.ts hands the loaded runtime config to setDoorwayCullConfig right after setEdition', () => {
    const src = readFileSync(resolve(ROOT, 'packages/renderer/src/main.ts'), 'utf8');
    expect(src).toMatch(/setEdition\(runtimeConfig\);[\s\S]{0,300}setDoorwayCullConfig\(runtimeConfig\);/);
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-doorway-cfg-')); });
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

    it('an env file saying "doorwayCull": false writes it, identical to the static release; the committed env files and an ambient variable never do', () => {
      const off = run({ ACJS_ENV: 'dw-off' }, envDirWith('dw-off', { doorwayCull: false }));
      expect(off.config.doorwayCull).toBe(false);
      expect(off.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), doorwayCull: false }));
      expect(off.raw).toMatch(/,"doorwayCull":false\}\n$/);
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name }).config, name).not.toHaveProperty('doorwayCull');
      expect(run({ ACJS_ENV: 'dreamweave', DOORWAY_CULL: '0', ACJS_DOORWAY_CULL: '0' }).config).not.toHaveProperty('doorwayCull');
      expect(run({ ACJS_BRIDGE_URL: 'wss://bridge.example.org', ACJS_EDITION: 'dreamweave', DOORWAY_CULL_OFF: '1' }).config).not.toHaveProperty('doorwayCull');
      // true is not the kill switch
      expect(run({ ACJS_ENV: 'dw-on' }, envDirWith('dw-on', { doorwayCull: true })).config).not.toHaveProperty('doorwayCull');
    });
  });
});
