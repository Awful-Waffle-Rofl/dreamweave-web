/**
 * `ServerObjectManager.appearanceOf` (the ObjDesc -> acgl2 `appearance.set` input, A3.3) against the overrides three's own world-object build
 * (`ServerObjectManager.buildMesh`, which composes the palette inline) hands `createSetupMeshWithOverrides`.
 *
 * Both are called on the real prototypes with a stub `this` (the palette loader and a capturing setup renderer), so the real code runs on both sides and nothing
 * here restates a formula. They agree for every in-range sub-palette. They differ in ONE documented case: a sub-palette range that runs past the end of the
 * composite palette. `buildAppearanceOverrides` (held copies in three, and acgl2) refuses the whole range as retail's `Palette::Modify @ 0053e160` does;
 * `buildMesh` applies the in-bounds part. The test pins that difference so a change to either side is seen.
 */
import { describe, expect, it } from 'vitest';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';

interface Data {
  setupId: number;
  basePalette: number;
  subPalettes: Array<{ paletteId: number; offset: number; length: number }>;
  textureChanges: Array<{ partIndex: number; oldTexture: number; newTexture: number }>;
  animPartChanges: Array<{ partIndex: number; partId: number }>;
}

const PALETTES = new Map<number, number[]>([
  [0x04000001, Array.from({ length: 64 }, (_, i) => 0xff000000 + i)],
  [0x04000002, Array.from({ length: 64 }, (_, i) => 0xff00ff00 + i)],
  [0x04000003, Array.from({ length: 64 }, (_, i) => 0xffff0000 + i)],
]);

function stub(): { self: unknown; captured: Array<{ textures: unknown; palette: number[] | undefined }> } {
  const captured: Array<{ textures: unknown; palette: number[] | undefined }> = [];
  const self = {
    appearanceManager: { loadPaletteColors: (id: number) => PALETTES.get(id) },
    setupModelRenderer: {
      createSetupMeshWithOverrides: (_setup: number, _placement: number, _parts: unknown, textures: unknown, palette: number[] | undefined) => {
        captured.push({ textures, palette });
        return null;
      },
    },
  };
  return { self, captured };
}

function both(data: Data): { ours: { perPartTextureOverrides?: Map<number, Map<number, number>>; paletteColors?: number[] } | null; three: { textures: unknown; palette: number[] | undefined } } {
  const proto = ServerObjectManager.prototype as unknown as { appearanceOf(d: Data): never; buildMesh(d: Data): unknown };
  const a = stub();
  const ours = proto.appearanceOf.call(a.self, data) as unknown as ReturnType<typeof both>['ours'];
  const b = stub();
  proto.buildMesh.call(b.self, data);
  expect(b.captured.length).toBe(1);
  return { ours, three: b.captured[0] };
}

const base = (over: Partial<Data>): Data => ({ setupId: 0x02000001, basePalette: 0x04000001, subPalettes: [], textureChanges: [], animPartChanges: [], ...over });

describe('appearanceOf against three\'s world-object build', () => {
  it('in-range sub-palettes and texture changes: the same composite palette and the same per-part texture map', () => {
    const d = base({
      subPalettes: [{ paletteId: 0x04000002, offset: 8, length: 8 }, { paletteId: 0x04000003, offset: 40, length: 4 }],
      textureChanges: [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }, { partIndex: 3, oldTexture: 0x05000001, newTexture: 0x05000009 }, { partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000004 }],
    });
    const { ours, three } = both(d);
    expect(ours!.paletteColors).toEqual(three.palette);
    expect(ours!.paletteColors![8]).toBe(0xff00ff00 + 8); // the sub-palette's own entry at the same index
    expect(ours!.paletteColors![0]).toBe(0xff000000);
    expect(ours!.perPartTextureOverrides).toEqual(three.textures);
    expect(ours!.perPartTextureOverrides!.get(0)!.get(0x05000001)).toBe(0x05000004); // the last change of a (part, old) pair wins
  });

  it('nothing to change: null (acgl2 keeps the model\'s own surfaces), and three passes no maps either', () => {
    const { ours, three } = both(base({}));
    expect(ours).toBeNull();
    expect(three.palette).toBeUndefined();
    expect(three.textures).toBeUndefined();
    const t2 = both(base({ textureChanges: [{ partIndex: 1, oldTexture: 1, newTexture: 2 }] }));
    expect(t2.ours!.paletteColors).toBeUndefined();
    expect(t2.ours!.perPartTextureOverrides).toEqual(t2.three.textures);
  });

  it('a base palette alone, or sub-palettes with no base palette, change nothing in either', () => {
    expect(both(base({})).three.palette).toBeUndefined();
    const { ours, three } = both(base({ basePalette: 0, subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 4 }] }));
    expect(ours).toBeNull();
    expect(three.palette).toBeUndefined();
  });

  it('a sub-palette range past the end of the palette: three applies the in-bounds part, appearanceOf (retail Palette::Modify) refuses the whole range - the one documented difference', () => {
    const d = base({ subPalettes: [{ paletteId: 0x04000002, offset: 60, length: 8 }] });
    const { ours, three } = both(d);
    expect(three.palette![60]).toBe(0xff00ff00 + 60); // in-bounds part applied
    expect(three.palette![63]).toBe(0xff00ff00 + 63);
    expect(ours!.paletteColors).toEqual(PALETTES.get(0x04000001)); // refused: the base palette unchanged
    expect(ours!.paletteColors).not.toEqual(three.palette);
  });
});
