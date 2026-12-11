/**
 * DreamWeave fork: the doorway planes stage's deployment kill switch, config.json `"doorwayPlanes": false` (PR #312 default flip, the shape of `"doorwayCull": false` and `"terrainCull": false`).
 * Off, the second stage (dreamweave/world/portalViews.ts) stands down for every player of that deployment with no rebuild; the rest of the doorway cull keeps running.
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `false`.
 * - The release builder and the Caddy image's entrypoint write it only from an env file that says so, never from an ambient variable, and agree.
 * - The flag rides setEdition (dreamweave/edition.ts), the call main.ts already makes with the whole runtime config; the chain config -> setEdition -> doorwayPlanesOn is run, not source-scanned, in verify-perf-doorway-planes.ts.
 * - The committed env files do not carry it (the stage stays on in every deployment until someone writes it).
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

describe('config.json doorwayPlanes', () => {
  it('RuntimeConfig: the DreamWeave edition reads exactly false; anything else, and the upstream edition, leave the key absent', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave', doorwayPlanes: false }, '', false).doorwayPlanes).toBe(false);
    for (const bad of [true, 0, 'false', null, 'off', undefined]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', doorwayPlanes: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('doorwayPlanes');
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('doorwayPlanes');
    expect(resolveRuntimeConfig({ edition: 'webac', doorwayPlanes: false }, '', false)).not.toHaveProperty('doorwayPlanes');
    expect(resolveRuntimeConfig({ doorwayPlanes: false }, '', false)).not.toHaveProperty('doorwayPlanes');
  });

  it('the release builder writes it only for a DreamWeave env file that says false', () => {
    const base = readJson('deploy/web/env/dreamweave.json');
    expect(buildConfig({ ...base, doorwayPlanes: false }).doorwayPlanes).toBe(false);
    for (const v of [true, 'false', 0, null]) expect(buildConfig({ ...base, doorwayPlanes: v }), JSON.stringify(v)).not.toHaveProperty('doorwayPlanes');
    expect(buildConfig(base)).not.toHaveProperty('doorwayPlanes');
    expect(buildConfig({ ...readJson('deploy/web/env/production.json'), doorwayPlanes: false })).not.toHaveProperty('doorwayPlanes');
  });

  it('no committed env file carries it: every deployment keeps the stage on until an env file says false', () => {
    for (const f of ENV_FILES) expect(readJson(`deploy/web/env/${f}.json`), f).not.toHaveProperty('doorwayPlanes');
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-planes-cfg-')); });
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

    it('an env file saying "doorwayPlanes": false writes it, identical to the static release; the committed env files and an ambient variable never do', () => {
      const off = run({ ACJS_ENV: 'dw-off' }, envDirWith('dw-off', { doorwayPlanes: false }));
      expect(off.config.doorwayPlanes).toBe(false);
      expect(off.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), doorwayPlanes: false }));
      expect(off.raw).toMatch(/,"doorwayPlanes":false,"telemetry":true\}\n$/);
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name }).config, name).not.toHaveProperty('doorwayPlanes');
      expect(run({ ACJS_ENV: 'dreamweave', DOORWAY_PLANES: '0', ACJS_DOORWAY_PLANES: '0' }).config).not.toHaveProperty('doorwayPlanes');
      expect(run({ ACJS_BRIDGE_URL: 'wss://bridge.example.org', ACJS_EDITION: 'dreamweave', DOORWAY_PLANES_OFF: '1' }).config).not.toHaveProperty('doorwayPlanes');
      // true is not the kill switch
      expect(run({ ACJS_ENV: 'dw-on' }, envDirWith('dw-on', { doorwayPlanes: true })).config).not.toHaveProperty('doorwayPlanes');
    });
  });
});
