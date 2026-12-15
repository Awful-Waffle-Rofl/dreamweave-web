/**
 * BUG.own-objdescevent-dropped — the local player's own ObjDescEvent was
 * silently dropped: main.ts routed every ObjDescEvent to
 * ServerObjectManager.updateAppearance(), but the player's own CreateObject
 * returns early (main.ts onObjectCreate) so the own guid is never in the
 * SOM object map — updateAppearance() found nothing and equip/dequip
 * texture+palette swaps, barber results, and ShowYourHelm/ShowYourCloak
 * toggles never changed the player's in-world model until relog.
 *
 * ACE ground truth (the server DOES send these to self):
 *  - WorldObject_Networking.cs:1418 — EnqueueBroadcast(bool sendSelf = true,
 *    ...): `if (this is Player self) self.Session.Network.EnqueueSend(msgs)`.
 *  - Creature_Equipment.cs:365 (equip) / :438 (dequip) —
 *    EnqueueBroadcast(new GameMessageObjDescEvent(this)).
 *  - Player_Character.cs:581 — barber finish, same broadcast.
 *  - GameActionSetSingleCharacterOption.cs:27/31 — ShowYourCloak /
 *    ShowYourHelmOrHeadGear toggles, same broadcast.
 *
 * Retail client ground truth: SmartBox::HandleObjDescEvent @ 00453340
 * resolves ANY guid — the local player included — through
 * CObjectMaint::GetObjectA and applies UpdateVisualDesc gated on the
 * ObjectInstance timestamp (update_times[8]). Our player model lives
 * outside SOM, so the fix adds a dedicated own-appearance path:
 * buildAppearanceOverrides (shared with the initial player build). (C13c: the
 * in-place part swap, `transplantPartChildren`, went with the three model it swapped.)
 */
import { describe, it, expect } from 'vitest';
import { buildAppearanceOverrides } from '../packages/world-geom/src/appearance.js';

describe('BUG.own-objdescevent-dropped — buildAppearanceOverrides', () => {
  it('returns all-undefined overrides for an empty appearance', () => {
    const ov = buildAppearanceOverrides(
      { basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] },
      () => null,
    );
    expect(ov.partChanges).toBeUndefined();
    expect(ov.perPartTextureOverrides).toBeUndefined();
    expect(ov.paletteColors).toBeUndefined();
  });

  it('maps animPartChanges to part index → GfxObj id', () => {
    const ov = buildAppearanceOverrides(
      {
        basePalette: 0, subPalettes: [], textureChanges: [],
        animPartChanges: [
          { partIndex: 0, partId: 0x01000abc },
          { partIndex: 5, partId: 0x01000def },
        ],
      },
      () => null,
    );
    expect(ov.partChanges?.get(0)).toBe(0x01000abc);
    expect(ov.partChanges?.get(5)).toBe(0x01000def);
    expect(ov.partChanges?.size).toBe(2);
  });

  it('groups texture changes per part — a swap on part 2 does not leak to part 3', () => {
    const ov = buildAppearanceOverrides(
      {
        basePalette: 0, subPalettes: [], animPartChanges: [],
        textureChanges: [
          { partIndex: 2, oldTexture: 0x05001111, newTexture: 0x05002222 },
          { partIndex: 2, oldTexture: 0x05003333, newTexture: 0x05004444 },
          { partIndex: 3, oldTexture: 0x05001111, newTexture: 0x05009999 },
        ],
      },
      () => null,
    );
    expect(ov.perPartTextureOverrides?.get(2)?.get(0x05001111)).toBe(0x05002222);
    expect(ov.perPartTextureOverrides?.get(2)?.get(0x05003333)).toBe(0x05004444);
    expect(ov.perPartTextureOverrides?.get(3)?.get(0x05001111)).toBe(0x05009999);
    expect(ov.perPartTextureOverrides?.get(3)?.has(0x05003333)).toBe(false);
  });

  it('composites sub-palette ranges over the base palette at matching indices', () => {
    const palettes = new Map<number, number[]>([
      [0x04000001, [1, 1, 1, 1, 1, 1, 1, 1]],   // base
      [0x04000002, [9, 9, 9, 9, 9, 9, 9, 9]],   // override source
    ]);
    const ov = buildAppearanceOverrides(
      {
        basePalette: 0x04000001,
        subPalettes: [{ paletteId: 0x04000002, offset: 2, length: 3 }],
        textureChanges: [], animPartChanges: [],
      },
      (id) => palettes.get(id),
    );
    // Indices 2..4 replaced from the override palette's SAME indices.
    expect(ov.paletteColors).toEqual([1, 1, 9, 9, 9, 1, 1, 1]);
  });

  it('produces no composite when basePalette is 0 or base colors fail to load', () => {
    const ovNoBase = buildAppearanceOverrides(
      {
        basePalette: 0,
        subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 2 }],
        textureChanges: [], animPartChanges: [],
      },
      () => [5, 5],
    );
    expect(ovNoBase.paletteColors).toBeUndefined();

    const ovLoadFail = buildAppearanceOverrides(
      {
        basePalette: 0x04000001,
        subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 2 }],
        textureChanges: [], animPartChanges: [],
      },
      () => null,
    );
    expect(ovLoadFail.paletteColors).toBeUndefined();
  });
});
