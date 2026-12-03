/**
 * DreamWeave fork: the FPS meter starts shown only where config.json says `"showFramerate": true` (the stage env).
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `true`.
 * - The committed env files: stage carries it, prod (and production.json) do not; the release builder passes it through.
 * - framerateStartsShown (dreamweave/framerateDefault.ts) is the one decision main.ts asks.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildConfig } from '../tools/lib/web-release.mjs';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { framerateStartsShown } from '../packages/renderer/src/dreamweave/framerateDefault.js';

const ROOT = resolve(__dirname, '..');
const readJson = (rel: string) => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));

describe('RuntimeConfig showFramerate', () => {
  it('the stage env file resolves to true; the prod env file and production.json leave the key absent', () => {
    expect(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave-stage.json')), '', false).showFramerate).toBe(true);
    expect(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave.json')), '', false)).not.toHaveProperty('showFramerate');
    expect(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/production.json')), '', false)).not.toHaveProperty('showFramerate');
  });

  it('the stage env differs from the prod env in the one new key only (besides its own hosts)', () => {
    const stage = readJson('deploy/web/env/dreamweave-stage.json'), prod = readJson('deploy/web/env/dreamweave.json');
    expect(prod).not.toHaveProperty('showFramerate');
    const { showFramerate, ...rest } = stage;
    expect(showFramerate).toBe(true);
    expect(Object.keys(rest).sort()).toEqual(Object.keys(prod).sort());
  });

  it('the upstream edition never gets the key, whatever config.json or the URL says', () => {
    expect(resolveRuntimeConfig({ showFramerate: true }, '', false)).not.toHaveProperty('showFramerate');
    expect(resolveRuntimeConfig({ edition: 'webac', showFramerate: true }, '?showFramerate=1', true)).not.toHaveProperty('showFramerate');
  });

  it('a non-boolean or false value leaves the key absent (present only when exactly true)', () => {
    for (const bad of ['true', 1, 'yes', null, {}, [], false]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', showFramerate: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('showFramerate');
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('showFramerate');
  });

  it('?showFramerate=1 applies in the DreamWeave edition only where URL overrides are on', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '?showFramerate=1', true).showFramerate).toBe(true);
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '?showFramerate=1', false)).not.toHaveProperty('showFramerate');
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '?showFramerate=0', true)).not.toHaveProperty('showFramerate');
  });

  it('the release builder carries the key only for a DreamWeave env file that says true', () => {
    expect(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', showFramerate: true }).showFramerate).toBe(true);
    expect(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', showFramerate: 'true' })).not.toHaveProperty('showFramerate');
    expect(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay' })).not.toHaveProperty('showFramerate');
  });
});

describe('framerateStartsShown', () => {
  it('is true only for the DreamWeave edition with showFramerate true', () => {
    expect(framerateStartsShown({ edition: 'dreamweave', showFramerate: true })).toBe(true);
    expect(framerateStartsShown({ edition: 'dreamweave' })).toBe(false);
    expect(framerateStartsShown({ edition: 'dreamweave', showFramerate: false })).toBe(false);
    expect(framerateStartsShown({ edition: 'webac', showFramerate: true })).toBe(false);
  });

  it('follows the resolved stage and prod configs', () => {
    expect(framerateStartsShown(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave-stage.json')), '', false))).toBe(true);
    expect(framerateStartsShown(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave.json')), '', false))).toBe(false);
  });
});
