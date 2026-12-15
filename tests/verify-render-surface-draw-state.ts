/**
 * RENDER.translucent-writes-depth - every surface follows D3DPolyRender::SetSurface @ 0059c4d0's blend / alpha-test / depth-write table (decomp :399029). The bug:
 * only Additive surfaces turned depth writes off, so a Translucent surface - including the translucency-1.0 "blocker" surfaces 0x08000034 / 0x080006C1 - drew nothing
 * yet still wrote depth and hid whatever lay behind it, and Alpha surfaces wrote depth over the scene.
 *
 * Also pinned here: SetSurface's alpha-test refs (s_256AlphaTestRef 100 for palettized textures, s_ddsAlphaTestRef 200 otherwise - globals.tsv) and ConstructMesh's delay
 * tags. The decision table is the pure `surfaceDrawState` that acgl2 reads (@ac/world-geom/surfaceState); the expected rows are the ones the three.js material
 * state was pinned to before models/MaterialFactory stopped building materials (blend = the material's `transparent`, alphaTest = a non-zero alpha-test ref).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { surfaceDrawState, surfaceBlendsAdditive, alphaTestRef, D3DBlend, surfaceDelayList } from '@ac/world-geom/surfaceState.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { SurfaceType as T } from '../packages/dat-parser/src/file-types/Surface.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

describe('SetSurface decision table (pure surfaceDrawState)', () => {
  // [name, type, blend, alphaTest, depthWrite]
  const rows: [string, number, boolean, boolean, boolean][] = [
    ['opaque image', T.Base1Image, false, false, true],
    ['clip-map: alpha test + ONE/INVSRCALPHA + depth write, after the opaque pass', T.Base1ClipMap, true, true, true],
    ['Alpha: blend, no alpha test, no depth write', T.Base1Image | T.Alpha, true, false, false],
    ['ClipMap + Alpha: alpha test + blend, depth write', T.Base1ClipMap | T.Alpha, true, true, true],
    ['Translucent: blend, no depth write', T.Base1Image | T.Translucent, true, false, false],
    ['ClipMap + Translucent: Translucent wins', T.Base1ClipMap | T.Translucent, true, false, false],
    ['Additive + Alpha: SRCALPHA/ONE, no depth write', T.Base1Image | T.Additive | T.Alpha, true, false, false],
    ['Additive alone: ONE/ONE, no depth write', T.Base1Image | T.Additive, true, false, false],
    ['ClipMap + Additive: alpha test keeps depth write', T.Base1ClipMap | T.Additive, true, true, true],
    ['ClipMap + Translucent + Additive: SRCALPHA/INVSRCALPHA, no depth write', T.Base1ClipMap | T.Translucent | T.Additive, true, false, false],
  ];
  for (const [name, type, blend, alphaTest, depthWrite] of rows) {
    it(name, () => {
      const s = surfaceDrawState(type);
      expect(s.blend).toBe(blend);
      expect(s.alphaTest).toBe(alphaTest);
      expect(s.depthWrite).toBe(depthWrite);
    });
  }

  it('Additive ONE/ONE and InvAlpha INVSRCALPHA/SRCALPHA use the exact D3D factors', () => {
    const add = surfaceDrawState(T.Base1Image | T.Additive);
    expect([add.src, add.dst]).toEqual([D3DBlend.One, D3DBlend.One]);
    const inv = surfaceDrawState(T.Base1Image | T.InvAlpha);
    expect([inv.src, inv.dst]).toEqual([D3DBlend.InvSrcAlpha, D3DBlend.SrcAlpha]);
    expect(inv.depthWrite).toBe(false);
  });

  it('the alpha-test ref follows the texture: 100 palettized, 200 otherwise', () => {
    expect(alphaTestRef(true)).toBe(100);
    expect(alphaTestRef(false)).toBe(200);
  });

  it('surfaceDrawState is the decomp table (pure)', () => {
    expect(surfaceDrawState(T.Base1Solid)).toEqual({ blend: false, src: D3DBlend.One, dst: D3DBlend.Zero, alphaTest: false, depthWrite: true, fog: true });
    expect(surfaceDrawState(T.Base1ClipMap)).toMatchObject({ blend: true, src: D3DBlend.One, dst: D3DBlend.InvSrcAlpha, alphaTest: true, depthWrite: true });
    expect(surfaceDrawState(T.Additive).fog).toBe(false);
    // the Cloudy cloud dome 0x08000023 (type 0x10114) is not additive; rain 0x10112 is
    expect(surfaceBlendsAdditive(0x10114)).toBe(false);
    expect(surfaceBlendsAdditive(0x10112)).toBe(true);
  });
});

describe('SetSurface delayed lists', () => {
  it('ConstructMesh\'s delay tags: Alpha/InvAlpha/Additive -> alpha list, else ClipMap -> clip list, else Translucent -> alpha list', () => {
    expect(surfaceDelayList(T.Base1Image)).toBe('none');
    expect(surfaceDelayList(T.Base1ClipMap)).toBe('clip');
    expect(surfaceDelayList(T.Base1ClipMap | T.Translucent)).toBe('clip');
    expect(surfaceDelayList(T.Base1ClipMap | T.Alpha)).toBe('alpha');
    expect(surfaceDelayList(T.Base1ClipMap | T.Additive)).toBe('alpha');
    expect(surfaceDelayList(T.Base1Image | T.Translucent)).toBe('alpha');
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('real surfaces (DAT)', () => {
  let factory: MaterialFactory;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    factory = new MaterialFactory(portal, new TextureManager(portal));
  });

  it('the translucency-1.0 blockers 0x08000034 / 0x080006C1 are Translucent solids that blend and write no depth', () => {
    for (const id of [0x08000034, 0x080006c1]) {
      const s = factory.getSurface(id)!;
      expect(s.type).toBe(T.Base1Solid | T.Translucent);
      expect(s.translucency).toBe(1);
      const st = surfaceDrawState(s.type);
      expect(st.blend).toBe(true);
      expect(st.depthWrite).toBe(false);
    }
  });

  it('the half-translucent clip-map window 0x08000155 blends without alpha test or depth write', () => {
    const s = factory.getSurface(0x08000155)!;
    expect(s.type & 0xff).toBe(T.Base1ClipMap | T.Translucent);
    expect(s.translucency).toBeCloseTo(0.5, 6);
    const st = surfaceDrawState(s.type);
    expect(st.blend).toBe(true);
    expect(st.alphaTest).toBe(false);
    expect(st.depthWrite).toBe(false);
  });
});
