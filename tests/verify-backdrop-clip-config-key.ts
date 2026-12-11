/**
 * DreamWeave fork: the indoor backdrop clip's deployment kill switch, config.json `"backdropClip": false` (the default flip of PR #327, the shape of `"doorwayPlanes": false` and `"terrainCull": false`).
 * Off, the clip (dreamweave/world/backdropClip.ts) stands down for every player of that deployment with no rebuild; the rest of the doorway cull keeps running.
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `false`.
 * - The release builder and the Caddy image's entrypoint write it only from an env file that says so, never from an ambient variable, and agree.
 * - The flag rides setEdition (dreamweave/edition.ts), the call main.ts already makes with the whole runtime config; the chain config -> setEdition -> backdropClipOn is run, not source-scanned, at the bottom of this file.
 * - The committed env files do not carry it (the stage stays on in every deployment until someone writes it).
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

describe('config.json backdropClip', () => {
  it('RuntimeConfig: the DreamWeave edition reads exactly false; anything else, and the upstream edition, leave the key absent', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave', backdropClip: false }, '', false).backdropClip).toBe(false);
    for (const bad of [true, 0, 'false', null, 'off', undefined]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', backdropClip: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('backdropClip');
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('backdropClip');
    expect(resolveRuntimeConfig({ edition: 'webac', backdropClip: false }, '', false)).not.toHaveProperty('backdropClip');
    expect(resolveRuntimeConfig({ backdropClip: false }, '', false)).not.toHaveProperty('backdropClip');
  });

  it('the release builder writes it only for a DreamWeave env file that says false', () => {
    const base = readJson('deploy/web/env/dreamweave.json');
    expect(buildConfig({ ...base, backdropClip: false }).backdropClip).toBe(false);
    for (const v of [true, 'false', 0, null]) expect(buildConfig({ ...base, backdropClip: v }), JSON.stringify(v)).not.toHaveProperty('backdropClip');
    expect(buildConfig(base)).not.toHaveProperty('backdropClip');
    expect(buildConfig({ ...readJson('deploy/web/env/production.json'), backdropClip: false })).not.toHaveProperty('backdropClip');
  });

  it('no committed env file carries it: every deployment keeps the clip on until an env file says false', () => {
    for (const f of ENV_FILES) expect(readJson(`deploy/web/env/${f}.json`), f).not.toHaveProperty('backdropClip');
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-backdrop-cfg-')); });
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

    it('an env file saying "backdropClip": false writes it, identical to the static release; the committed env files and an ambient variable never do', () => {
      const off = run({ ACJS_ENV: 'dw-off' }, envDirWith('dw-off', { backdropClip: false }));
      expect(off.config.backdropClip).toBe(false);
      expect(off.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), backdropClip: false }));
      expect(off.raw).toMatch(/,"backdropClip":false,"telemetry":true\}\n$/);
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name }).config, name).not.toHaveProperty('backdropClip');
      expect(run({ ACJS_ENV: 'dreamweave', BACKDROP_CLIP: '0', ACJS_BACKDROP_CLIP: '0' }).config).not.toHaveProperty('backdropClip');
      expect(run({ ACJS_BRIDGE_URL: 'wss://bridge.example.org', ACJS_EDITION: 'dreamweave', BACKDROP_CLIP_OFF: '1' }).config).not.toHaveProperty('backdropClip');
      // true is not the kill switch
      expect(run({ ACJS_ENV: 'dw-on' }, envDirWith('dw-on', { backdropClip: true })).config).not.toHaveProperty('backdropClip');
    });
  });
});

describe('the real page switches and the config.json kill switch (a fresh module per case: pagePerfSwitch caches its first answer)', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });
  const read = async (search: string, edition = 'dreamweave', config: Record<string, unknown> | null = null, urlOverrides = false): Promise<{ clip: boolean; dry: boolean }> => {
    vi.resetModules();
    vi.stubEnv('VITE_ACJS_EDITION', edition); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', urlOverrides ? '1' : '');
    vi.stubGlobal('location', { search });
    const m = await import('../packages/renderer/src/dreamweave/world/backdropClip.js');
    if (config) {
      const ed = await import('../packages/renderer/src/dreamweave/edition.js');
      const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
      ed.setEdition(rc.resolveRuntimeConfig(config, '', false)); // the chain main.ts runs: config.json -> resolveRuntimeConfig -> setEdition
    }
    return { clip: m.backdropClipOn(), dry: m.backdropClipDryOn() };
  };
  it('the DreamWeave default is on (a constant a test can pin); no switch: on in the DreamWeave edition, off upstream; `=0` is the kill switch on every build', async () => {
    const m = await import('../packages/renderer/src/dreamweave/world/backdropClip.js');
    expect(m.BACKDROP_CLIP_DREAMWEAVE_DEFAULT).toBe(true);
    expect(await read('')).toEqual({ clip: true, dry: false });
    expect(await read('', 'webac')).toEqual({ clip: false, dry: false });
    for (const urlOverrides of [false, true]) expect(await read('?backdropclip=0', 'dreamweave', null, urlOverrides)).toEqual({ clip: false, dry: false });
  });
  it('`=1` is honoured only where URL overrides are on: it is how the upstream edition gets the clip, and a production build ignores it', async () => {
    // upstream the master doorway cull is off by default too, so the clip needs both switches
    expect(await read('?doorwaycull=1&backdropclip=1', 'webac', null, true)).toEqual({ clip: true, dry: false });
    expect(await read('?backdropclip=1', 'webac', null, true)).toEqual({ clip: false, dry: false });
    expect(await read('?doorwaycull=1&backdropclip=1', 'webac', null, false)).toEqual({ clip: false, dry: false });
    expect(await read('?backdropclipdry=1', 'dreamweave', null, true)).toEqual({ clip: true, dry: true });
    expect(await read('?backdropclipdry=1', 'dreamweave', null, false)).toEqual({ clip: true, dry: false });
  });
  it('the master composes: the clip needs ?doorwaycull on AND its own switch on', async () => {
    expect(await read('?doorwaycull=1')).toEqual({ clip: true, dry: false });
    expect(await read('?doorwaycull=0')).toEqual({ clip: false, dry: false });
    expect(await read('?doorwaycull=0&backdropclip=1', 'dreamweave', null, true)).toEqual({ clip: false, dry: false });
    expect(await read('', 'dreamweave', { edition: 'dreamweave', doorwayCull: false })).toEqual({ clip: false, dry: false });
  });
  it('config.json "backdropClip": false turns the clip off for everyone (it beats ?backdropclip=1) and leaves the rest of the cull on; a config without the key, or a non-false value, changes nothing', async () => {
    expect(await read('', 'dreamweave', { edition: 'dreamweave', backdropClip: false })).toEqual({ clip: false, dry: false });
    expect(await read('?backdropclip=1', 'dreamweave', { edition: 'dreamweave', backdropClip: false }, true)).toEqual({ clip: false, dry: false });
    expect(await read('', 'dreamweave', { edition: 'dreamweave' })).toEqual({ clip: true, dry: false });
    expect(await read('', 'dreamweave', { edition: 'dreamweave', backdropClip: true })).toEqual({ clip: true, dry: false });
    // the master cull is untouched by the clip's own kill switch
    vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '' });
    const m = await import('../packages/renderer/src/dreamweave/world/backdropClip.js');
    const dc = await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js');
    const ed = await import('../packages/renderer/src/dreamweave/edition.js');
    const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
    ed.setEdition(rc.resolveRuntimeConfig({ edition: 'dreamweave', backdropClip: false }, '', false));
    expect(dc.doorwayCullOn()).toBe(true);
    expect(m.backdropClipOn()).toBe(false);
    ed.resetEdition();
    expect(m.backdropClipOn()).toBe(true); // resetEdition releases it
  });
  it('the BackdropClip hook follows it: mode() is the dry/live/off switch the page resolves to, and acDebug\'s override beats the page switch', async () => {
    vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '' });
    const m = await import('../packages/renderer/src/dreamweave/world/backdropClip.js');
    const clip = new m.BackdropClip();
    expect(clip.mode().clip, 'on by default: live').toBe(1);
    clip.clipDebug = false;
    expect(clip.mode().clip).toBe(0);
    clip.clipDebug = null; clip.clipDry = true;
    expect(clip.mode().clip, 'dry').toBe(2);
  });
  it('the dry twin honours the off switches: ?backdropclip=0, config "backdropClip": false and the master cull leave mode() at 0 even with ?backdropclipdry=1; with the clip on, dry is 2 (review of #343, F2)', async () => {
    const mode = async (search: string, config: Record<string, unknown> | null = null, setup?: (c: { clipDebug: boolean | null; clipDry: boolean }) => void): Promise<number> => {
      vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', '1'); vi.stubGlobal('location', { search });
      const m = await import('../packages/renderer/src/dreamweave/world/backdropClip.js');
      if (config) {
        const ed = await import('../packages/renderer/src/dreamweave/edition.js');
        const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
        ed.setEdition(rc.resolveRuntimeConfig(config, '', false));
      }
      const clip = new m.BackdropClip();
      setup?.(clip);
      return clip.mode().clip;
    };
    expect(await mode('?backdropclipdry=1'), 'on by default, dry asked: dry').toBe(2);
    expect(await mode(''), 'on by default: live').toBe(1);
    expect(await mode('?backdropclip=0&backdropclipdry=1'), '?backdropclip=0 beats the dry param').toBe(0);
    expect(await mode('?backdropclipdry=1', { edition: 'dreamweave', backdropClip: false }), 'the config kill switch beats the dry param').toBe(0);
    expect(await mode('?doorwaycull=0&backdropclipdry=1'), 'the master cull off beats the dry param').toBe(0);
    // acDebug.setBackdropClip(true, true), what the visibility sweep does, still tags whatever the page says; (false, true) is off
    expect(await mode('?backdropclip=0', null, (c) => { c.clipDebug = true; c.clipDry = true; })).toBe(2);
    expect(await mode('', null, (c) => { c.clipDebug = false; c.clipDry = true; })).toBe(0);
  });
});
