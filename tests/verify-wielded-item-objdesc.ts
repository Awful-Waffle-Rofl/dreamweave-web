/**
 * RECON.wielded-item-objdesc — a held item's mesh is built from the item's
 * OWN CreateObject: PhysicsDesc setup + ObjScale and the ObjDesc palettes,
 * texture maps and part swaps (retail parents the item's own CPhysicsObj,
 * SmartBox::DoParentEvent @ 00452290). Pre-fix the player path took the
 * setup from a gitignored weenie-class export (nothing attached without
 * it) and both paths dropped the ObjDesc.
 */
import { describe, it, expect } from 'vitest';
import { InventoryManager } from '@ac/shared';
import {
  buildInventoryEntry,
  WorldObjectRecords,
  type InventoryEntrySource,
} from '../packages/renderer/src/network/objectSubjectRouting';
import { itemVisualDescOf, heldItemPlacement } from '../packages/renderer/src/models/WieldedItemVisual';

const SWORD_SETUP = 0x02000181;

function swordCreateObject(over: Partial<InventoryEntrySource> = {}): InventoryEntrySource {
  return {
    weenieClassId: 30,
    name: 'Dyed Sword',
    value: 100,
    burden: 50,
    stackSize: 1,
    maxStackSize: 1,
    containerId: 0x50000001,
    iconId: 0x06001234,
    validLocations: 0x00100000,
    itemType: 0x1,
    uiEffects: 0,
    usable: 1,
    setupId: SWORD_SETUP,
    objScale: 1.25,
    basePalette: 0x0400007e,
    subPalettes: [{ paletteId: 0x04001000, offset: 8, length: 8 }],
    textureChanges: [{ partIndex: 0, oldTexture: 0x05000100, newTexture: 0x05000200 }],
    animPartChanges: [{ partIndex: 1, partId: 0x01000500 }],
    ...over,
  };
}

describe('the item\'s CreateObject visual desc reaches its inventory entry', () => {
  it('buildInventoryEntry keeps setup, scale and ObjDesc', () => {
    const entry = buildInventoryEntry(swordCreateObject());
    expect(entry.visualDesc).toEqual({
      setupId: SWORD_SETUP,
      objScale: 1.25,
      translucency: 0, physicsState: 0, peTableId: 0,
      // webac#26: no AnimationFrame and no Movement → set_description's Default (0)
      placement: 0,
      basePalette: 0x0400007e,
      subPalettes: [{ paletteId: 0x04001000, offset: 8, length: 8 }],
      textureChanges: [{ partIndex: 0, oldTexture: 0x05000100, newTexture: 0x05000200 }],
      animPartChanges: [{ partIndex: 1, partId: 0x01000500 }],
    });
  });

  it('no setup on the wire → no visual desc; no ObjScale → scale 1', () => {
    expect(buildInventoryEntry(swordCreateObject({ setupId: 0 })).visualDesc).toBeUndefined();
    expect(itemVisualDescOf({ setupId: SWORD_SETUP })).toEqual({
      setupId: SWORD_SETUP, objScale: 1, translucency: 0, physicsState: 0, peTableId: 0, placement: 0, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    });
  });

  it('InventoryManager.addItem stores it (the own-inventory CreateObject route)', () => {
    const inv = new InventoryManager();
    inv.addItem(buildInventoryEntry(swordCreateObject()), 0x80000010);
    expect(inv.getItem(0x80000010)?.visualDesc?.setupId).toBe(SWORD_SETUP);
  });

  it('a ground object picked up keeps it (WorldObjectRecords.containIn — no fresh CreateObject)', () => {
    const records = new WorldObjectRecords();
    records.remember(0x80000020, { ...swordCreateObject({ containerId: 0 }), objectDescFlags: 0 });
    const carried = records.containIn(0x80000020, 0x50000001);
    expect(carried?.visualDesc?.setupId).toBe(SWORD_SETUP);
    expect(carried?.visualDesc?.textureChanges).toHaveLength(1);
  });
});

describe('a held item\'s placement', () => {
  it('without a ParentEvent placement: the CreateObject\'s Placement, else Default (no Movement) or Resting (Movement); a ParentEvent placement wins', () => {
    // ACE writes the wielded item's Placement in its PhysicsDesc (RightHandCombat = 1 here).
    expect(heldItemPlacement(undefined, itemVisualDescOf({ setupId: SWORD_SETUP, placement: 1 })!)).toBe(1);
    // No Placement and no Movement: set_description's SetPlacementFrame(animframe_id = 0) (webac#26).
    expect(heldItemPlacement(undefined, itemVisualDescOf({ setupId: SWORD_SETUP })!)).toBe(0);
    // Movement and no Placement: the Resting frame InitObjectEnd set stays.
    expect(heldItemPlacement(undefined, itemVisualDescOf({ setupId: SWORD_SETUP, initialMotion: {} })!)).toBe(0x65);
    // A ParentEvent placement still wins over all.
    expect(heldItemPlacement(4, itemVisualDescOf({ setupId: SWORD_SETUP, placement: 1 })!)).toBe(4);
    expect(heldItemPlacement(undefined, {})).toBe(0x65);
  });

  it('the visual carries the item\'s own Setup, ObjScale (a zero scale reads as 1), ObjDesc and translucency: what the wield files and the feed dresses the copy from', () => {
    const v = itemVisualDescOf(swordCreateObject())!;
    expect([v.setupId, v.objScale]).toEqual([SWORD_SETUP, 1.25]);
    expect(v.animPartChanges).toEqual([{ partIndex: 1, partId: 0x01000500 }]);
    expect(v.textureChanges).toEqual([{ partIndex: 0, oldTexture: 0x05000100, newTexture: 0x05000200 }]);
    expect(v.subPalettes).toEqual([{ paletteId: 0x04001000, offset: 8, length: 8 }]);
    expect(itemVisualDescOf(swordCreateObject({ objScale: 0 }))!.objScale).toBe(1);
    expect(itemVisualDescOf({ setupId: SWORD_SETUP, translucency: 0.5 })!.translucency).toBe(0.5);
  });
});
