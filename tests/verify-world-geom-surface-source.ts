/**
 * @ac/world-geom surfaceTextureSource - the three.js-free texture choice, extracted from MaterialFactory.createMaterialFromSurface
 * (acgl2 M3 prep: the three.js renderer and acgl2 pick a surface's texture and palette from ONE copy).
 *
 * The pinned request text in tests/_harness/worldGeomSurfaceSrcGoldenValues.ts was recorded from the ORIGINAL
 * createMaterialFromSurface by tools/wg-surfsrc-golden-gen.ts at the pre-extraction commit, never by the code under test, over
 * 36 hand-built Surfaces (always run) and 166 portal.dat Surfaces (need the dats), each under 14 override fixtures (palette
 * override, zero palette override, texture overrides hit / miss / chain, composite colours, empty colours, clamp).
 * Each case is checked twice: through the renderer (MaterialFactory with a spy TextureManager) and through the pure function.
 * Without dats the real-surface block is skipped (2 tests); the hand-built ones still run.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { surfaceTextureSource, type SurfaceTextureSource } from '@ac/world-geom/surfaceState.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import * as G from './_harness/worldGeomSurfaceSrcGrids.js';
import { REAL_SURFACE_GOLDEN, SYNTH_SURFACE_GOLDEN } from './_harness/worldGeomSurfaceSrcGoldenValues.js';

/** The renderer path: MaterialFactory builds the material for real, the spy TextureManager records what it was asked for. */
function viaRenderer(surface: Surface): string[] {
  const spy = G.spyTextures();
  const factory = new MaterialFactory({} as never, spy.tm as never);
  const create = (factory as unknown as { createMaterialFromSurface(...a: unknown[]): unknown }).createMaterialFromSurface.bind(factory);
  return G.fixturesFor(surface).map((fx) => {
    spy.reset();
    create(surface, fx.paletteOverride, fx.textureOverrides, fx.paletteColors, false, fx.clampUV);
    return G.requestText(spy.last());
  });
}

const asRequest = (src: SurfaceTextureSource | null, clampUV: boolean): G.TexRequest => {
  if (!src) return { kind: 'none' };
  if (src.paletteColors) return { kind: 'palette', textureId: src.textureId, paletteColors: src.paletteColors, isClip: src.isClip, clampUV };
  return { kind: 'plain', textureId: src.textureId, paletteId: src.paletteId, isClip: src.isClip, clampUV };
};

/** The pure path. */
function viaPure(surface: Surface): string[] {
  return G.fixturesFor(surface).map((fx) => G.requestText(asRequest(surfaceTextureSource(surface, fx.paletteOverride, fx.textureOverrides, fx.paletteColors), fx.clampUV)));
}

describe('@ac/world-geom surfaceTextureSource - hand-built surfaces vs the pre-extraction renderer', () => {
  const cases = G.syntheticSurfaces();

  it('pins every hand-built surface (the golden table is complete)', () => {
    expect(cases.map((c) => c.name).sort()).toEqual(Object.keys(SYNTH_SURFACE_GOLDEN).sort());
    expect(G.fixturesFor({ origTextureId: 1 }).length).toBe(14);
  });

  for (const c of cases) {
    it(`${c.name}: the renderer asks for exactly what the old build asked for`, () => {
      expect(viaRenderer(c.surface)).toEqual(SYNTH_SURFACE_GOLDEN[c.name]);
    });
    it(`${c.name}: the pure function answers exactly what the old build asked for`, () => {
      expect(viaPure(c.surface)).toEqual(SYNTH_SURFACE_GOLDEN[c.name]);
    });
  }

  it('positive controls: the fixtures reach every branch the function has', () => {
    const all = Object.values(SYNTH_SURFACE_GOLDEN).flat();
    expect(all.some((r) => r === '-')).toBe(true);                    // untextured / no texture id
    expect(all.some((r) => r.startsWith('P'))).toBe(true);            // composite palette
    expect(all.some((r) => /^T[0-9a-f]+\/-\//.test(r))).toBe(true);   // no palette
    expect(all.some((r) => /^T[0-9a-f]+\/[0-9a-f]+\//.test(r))).toBe(true); // a palette id
    expect(all.some((r) => r.includes('/c/'))).toBe(true);            // clip map
    expect(all.some((r) => r.endsWith('/u'))).toBe(true);             // clamp
    expect(all.some((r) => r.startsWith('T5000abc'))).toBe(true);     // a texture override hit
    expect(all.some((r) => r.startsWith('T5000abd'))).toBe(false);    // the chain's second hop is never taken
    const s = G.syntheticSurfaces().find((x) => x.name === 'synth-image-ids')!.surface;
    const [plain, palOv, palZero] = viaPure(s);
    expect(plain).toBe('T6001234/4000777/n/-');
    expect(palOv).toBe('T6001234/4000123/n/-');
    expect(palZero).toBe('T6001234/-/n/-');                           // an override of 0 is "no palette", not the surface's own
  });

  it('a Surface read from the dat format and a hand-built one answer alike', () => {
    // Base1Image surface: type 2, texture 0x06001234, palette 0x04000777, then colour-free tail floats.
    const bytes = new Uint8Array(24);
    const dv = new DataView(bytes.buffer);
    dv.setUint32(0, 2, true); dv.setUint32(4, 0x06001234, true); dv.setUint32(8, 0x04000777, true);
    const read = Surface.read(new DatReader(bytes.buffer));
    expect(surfaceTextureSource(read, undefined, undefined, undefined)).toEqual({ textureId: 0x06001234, paletteId: 0x04000777, paletteColors: undefined, isClip: false });
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom surfaceTextureSource - real portal.dat surfaces vs the pre-extraction renderer', () => {
  let portal: DatDatabase;
  const load = (hexId: string): Surface => Surface.read(new DatReader(portal.getFileData(parseInt(hexId, 16))!));
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('the renderer asks for exactly what the old build asked for, for every sampled surface under every fixture', () => {
    const ids = Object.keys(REAL_SURFACE_GOLDEN);
    expect(ids.length).toBeGreaterThanOrEqual(150);
    for (const id of ids) expect(viaRenderer(load(id)), id).toEqual(REAL_SURFACE_GOLDEN[id]);
  });

  it('the pure function answers exactly what the old build asked for, for every sampled surface under every fixture', () => {
    for (const id of Object.keys(REAL_SURFACE_GOLDEN)) expect(viaPure(load(id)), id).toEqual(REAL_SURFACE_GOLDEN[id]);
  });

  it('positive controls: the sample holds clip maps, palettized surfaces, and untextured ones', () => {
    const all = Object.values(REAL_SURFACE_GOLDEN).flat();
    expect(all.filter((r) => r.includes('/c/')).length).toBeGreaterThan(100);
    expect(all.filter((r) => /^T[0-9a-f]+\/[0-9a-f]+\//.test(r)).length).toBeGreaterThan(100);
    expect(all.filter((r) => r === '-').length).toBeGreaterThan(14);
    expect(all.filter((r) => r.startsWith('P')).length).toBeGreaterThan(100);
  });
});
