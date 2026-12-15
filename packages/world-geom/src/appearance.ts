/**
 * ObjDesc appearance derivation, three-free: the wire-format appearance arrays an ObjDesc carries, converted to the part-change map, the per-part
 * texture-override maps and the composite palette every consumer draws from (acgl2's dress, the paperdoll and examine figures, the chargen preview).
 * Moved from the renderer's models/AppearanceOverrides.ts (C1b-2a) with the bodies unchanged; the golden fixture that pinned them went with the three mesh build (materials unit).
 *
 * BUG.own-objdescevent-dropped - the local player's own ObjDescEvent (equip/dequip texture+palette swaps, barber results, ShowYourHelm / ShowYourCloak
 * toggles, all sent to self by ACE's EnqueueBroadcast(sendSelf: true)) needs the same ObjDesc conversion the initial CreateObject player build uses
 * (retail: SmartBox::HandleObjDescEvent @ 00453340 -> CObjectMaint::GetObjectA -> UpdateVisualDesc).
 */

/** The ObjDesc appearance fields shared by CreateObjectData and ObjDescEventData. */
export interface AppearanceData {
  basePalette: number;
  subPalettes: { paletteId: number; offset: number; length: number }[];
  textureChanges: { partIndex: number; oldTexture: number; newTexture: number }[];
  animPartChanges: { partIndex: number; partId: number }[];
}

export interface AppearanceOverrides {
  /** part index → replacement GfxObj ID, or undefined when no part changes. */
  partChanges?: Map<number, number>;
  /** part index → (old SurfaceTexture ID → new SurfaceTexture ID), or undefined. */
  perPartTextureOverrides?: Map<number, Map<number, number>>;
  /** Composite palette (base + sub-palette ranges), or undefined. */
  paletteColors?: number[];
}

/**
 * Palette::Modify @ 0053e160 — overlay one sub-palette range onto `dest`,
 * INDEX FOR INDEX: dest[i] = src[i] for i in [offset, offset + numColors).
 * The source palette's own entries at those indices are used, never its
 * first numColors entries. Retail refuses the whole range (returns 0, dest
 * unchanged) when offset + numColors runs past the destination palette.
 * `offset`/`numColors` are already in colours (Subpalette::UnPack @ 005adab0
 * stores the wire bytes << 3). Returns whether the range was applied.
 */
export function modifyPalette(
  dest: number[], src: readonly number[], offset: number, numColors: number,
): boolean {
  const end = offset + numColors;
  if (end > dest.length) return false;
  for (let i = offset; i < end && i < src.length; i++) dest[i] = src[i];
  return true;
}

/**
 * The colour scale of a server Subpalette range over a palette of
 * `paletteLength` colours. Parsed ranges are the wire bytes × 8
 * (Subpalette::UnPack @ 005adab0) — retail's palettes have 2048 entries.
 * The 1999 client's have 256 and it reads the bytes as colour indices: the
 * AC1999 server packs `offset >> 3` of a ×8 domain whose 1999 values are raw
 * (reference/ac1999 ObjDesc.cpp Subpalette::Pack, ClothingTable.cpp). Every
 * end-of-retail 0x04 Palette has 2048 entries and every 1999 one 256, so the
 * palette's own size decides; no era check (any other size, e.g. a test
 * palette, is taken as already in colours).
 */
export function subPaletteScale(paletteLength: number): number {
  return paletteLength === PALETTE_COLOURS_1999 ? PALETTE_COLOURS_1999 / 2048 : 1;
}

/** Every 1999 0x04 Palette's entry count (end of retail's are all 2048). */
const PALETTE_COLOURS_1999 = 256;

/**
 * The fixed face sub-palette ranges every character uses, in colours.
 * Retail builds them in ACCharGenData::GenerateBaseAppearanceData @ 005c28d0
 * and gmCG3DView::Update @ 004ee9d0 (also ClientCharGenState::
 * UpdateTrueFacePal @ 00563a20 for the face swatch): skin = PalSet(skin)
 * .GetPaletteID(skinShade) over 0..0xBF, hair = PalSet(mHairColorList
 * [hairColor]).GetPaletteID(hairShade) over 0xC0..0xFF, eyes =
 * mEyeColorList[eyeColor] (a Palette, not a set) over 0x100..0x13F. ACE
 * sends the same ranges for a player (WorldObject_Networking.cs: Skin 0x0/0x18,
 * Hair 0x18/0x8, Eyes 0x20/0x8 — wire bytes × 8). The CharGen hair-style and
 * eye-strip ObjDescs carry no sub-palettes of their own.
 */
export const FACE_SUBPALETTE_RANGES = {
  skin: { offset: 0x000, numColors: 0xc0 },
  hair: { offset: 0x0c0, numColors: 0x40 },
  eyes: { offset: 0x100, numColors: 0x40 },
} as const;

/**
 * Convert wire-format ObjDesc appearance arrays into the Map/palette shapes
 * `SetupModelRenderer.createSetupMeshWithOverrides` consumes. Extracted from
 * the own-CreateObject player-model build in main.ts so the ObjDescEvent
 * update path applies byte-identical conversion rules.
 */
export function buildAppearanceOverrides(
  app: AppearanceData,
  loadPaletteColors: (paletteId: number) => number[] | null | undefined,
): AppearanceOverrides {
  const partChanges = new Map<number, number>();
  for (const ap of app.animPartChanges) partChanges.set(ap.partIndex, ap.partId);

  // Group texture changes by partIndex — each change only applies to its
  // specific part (per ACE/ACViewer TextureMapChange semantics).
  const perPartTextureOverrides = new Map<number, Map<number, number>>();
  for (const tc of app.textureChanges) {
    let partMap = perPartTextureOverrides.get(tc.partIndex);
    if (!partMap) {
      partMap = new Map<number, number>();
      perPartTextureOverrides.set(tc.partIndex, partMap);
    }
    partMap.set(tc.oldTexture, tc.newTexture);
  }

  // Build composite palette from server sub-palette overrides.
  let paletteColors: number[] | undefined;
  if (app.basePalette && app.subPalettes.length > 0) {
    const baseColors = loadPaletteColors(app.basePalette);
    if (baseColors) {
      const composite = [...baseColors];
      const k = subPaletteScale(composite.length);
      for (const sp of app.subPalettes) {
        const colors = loadPaletteColors(sp.paletteId);
        if (!colors) continue;
        modifyPalette(composite, colors, sp.offset * k, sp.length * k);
      }
      paletteColors = composite;
    }
  }

  return {
    partChanges: partChanges.size > 0 ? partChanges : undefined,
    perPartTextureOverrides: perPartTextureOverrides.size > 0 ? perPartTextureOverrides : undefined,
    paletteColors,
  };
}
