/**
 * DreamWeave fork: the FPS meter starts shown only where config.json says `"showFramerate": true`. No committed env file
 * sets it (stage stopped 2026-12-08), so every deployment starts hidden; `@framerate` turns it on.
 *
 * - RuntimeConfig parses the key in the DreamWeave edition only, present only when exactly `true`.
 * - The committed env files: none carries it; the release builder passes it through when one does.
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
  it('no committed env file starts the meter shown: stage, prod and production.json all leave the key absent', () => {
    expect(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave-stage.json')), '', false)).not.toHaveProperty('showFramerate');
    expect(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave.json')), '', false)).not.toHaveProperty('showFramerate');
    expect(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/production.json')), '', false)).not.toHaveProperty('showFramerate');
  });

  it('the stage env carries the same keys as the prod env (besides its own hosts), no showFramerate', () => {
    const stage = readJson('deploy/web/env/dreamweave-stage.json'), prod = readJson('deploy/web/env/dreamweave.json');
    expect(prod).not.toHaveProperty('showFramerate');
    expect(stage).not.toHaveProperty('showFramerate');
    expect(Object.keys(stage).sort()).toEqual(Object.keys(prod).sort());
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

  it('is false for the resolved stage and prod configs (the meter starts hidden on both)', () => {
    expect(framerateStartsShown(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave-stage.json')), '', false))).toBe(false);
    expect(framerateStartsShown(resolveRuntimeConfig(buildConfig(readJson('deploy/web/env/dreamweave.json')), '', false))).toBe(false);
  });
});
