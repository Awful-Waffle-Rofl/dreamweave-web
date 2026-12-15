/**
 * VISUAL.night-sky-clouds-vs-retail — the Cloudy/Rainy cloud dome blends
 * like an alpha cloud layer, not additively.
 *
 * Retail A/B 2026-10-04 (13 towns, Cloudy night): retail's clouds are lit
 * magenta (the night ambient 0xC864FF × 0.40 over the texel) and hide the
 * stars; ours drew tan unlit clouds with the stars shining through them.
 * The cloud dome 0x01004C35's surface 0x08000023 is type 0x10114 =
 * Additive | Alpha | Translucent | Base1ClipMap. `D3DPolyRender::SetSurface`
 * @ 0059c4d0 first picks SRCALPHA/ONE for Alpha + Additive, then, because the
 * surface is Translucent AND alpha-tested (ClipMap), forces
 * SRCALPHA/INVSRCALPHA with the alpha test off. It is the only surface in
 * the EoL portal.dat with that flag combination.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { surfaceBlendsAdditive } from '@ac/world-geom/surfaceState.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { openDat } from './_harness/dat.js';

const PORTAL = 'dat/client_portal.dat';

describe('surfaceBlendsAdditive (D3DPolyRender::SetSurface blend choice)', () => {
  it('keeps plain Additive surfaces additive', () => {
    expect(surfaceBlendsAdditive(0x10000)).toBe(true);
    // Rain domes: Additive | Alpha | Translucent | Base1Image (no clip map).
    expect(surfaceBlendsAdditive(0x10112)).toBe(true);
    // Additive clip map that is not translucent: alpha-tested SRCALPHA/ONE.
    expect(surfaceBlendsAdditive(0x10104)).toBe(true);
  });

  it('a translucent clip map loses the additive blend', () => {
    expect(surfaceBlendsAdditive(0x10114)).toBe(false);
    expect(surfaceBlendsAdditive(0x10014)).toBe(false);
  });

  it('non-additive surfaces are never additive', () => {
    expect(surfaceBlendsAdditive(0x102)).toBe(false);
    expect(surfaceBlendsAdditive(0x114)).toBe(false);
  });
});

describe.skipIf(!existsSync(PORTAL))('the cloud dome surface 0x08000023 (DAT)', () => {
  let factory: MaterialFactory;
  beforeAll(() => {
    const portalDb = openDat(PORTAL);
    factory = new MaterialFactory(portalDb, new TextureManager(portalDb));
  });

  it('is the Additive|Alpha|Translucent|ClipMap surface', () => {
    expect(factory.getSurface(0x08000023)?.type).toBe(0x10114);
  });



});

// The sky meshes' placement (the landblock origin, the weather object over the viewer at z -120) is acgl2's since C4-sk layer 4: pinned in verify-acgl2-sky-pass.ts (the u_skyModel hand-off) and verify-acgl2-sky-frame.ts (the placement golden).
