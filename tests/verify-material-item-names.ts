/**
 * ACCWeenieObject::GetObjectName @ 0058e6e0: an object with a material is
 * named "<material> <name>", with any copy of the material already in the name
 * taken out first. A bag of loot named only "Dinner Plate" did not say what it
 * would salvage into. Display only: the stored name (what loot rules and
 * automation match on) stays as the server sent it.
 */
import { describe, it, expect } from 'vitest';
import { getAppropriateName, getPluralName, withMaterialName, MaterialType, EquipMask, CombatUse } from '../packages/shared/src/index.js';
import { itemTooltipText } from '../packages/renderer/src/ui/HudTooltips.js';
import { worldHoverTooltipText } from '../packages/renderer/src/ui/WorldHoverTooltip.js';
import { examineHeaderTitle, resolveExamineHeader } from '../packages/renderer/src/ui/examineHeader.js';
import { composeItemPopoverInfo } from '../packages/renderer/src/dreamweave/ui/itemPopover/wireItemPopover.js';
import { resolveUseTarget } from '../packages/renderer/src/input/UseTargetObject.js';
import { tradeItemEntryFor } from '../packages/renderer/src/ui/tradeItemEntry.js';
import { OpenContainerTracker } from '../packages/renderer/src/world/OpenContainerTracker.js';
import { autoWieldPrecheck, type PaperdollWearContext } from '../packages/renderer/src/inventory/PaperdollDragObject.js';
import { placementObjectFromRecords } from '../packages/renderer/src/inventory/PlacementObjectOf.js';
import { ItemShortcutRestorer } from '../packages/renderer/src/network/itemShortcutRestore.js';
import { makeSom } from './_harness/somFixture.js';
import { buildInventoryEntry } from '../packages/renderer/src/network/objectSubjectRouting.js';

const PORCELAIN = MaterialType.Porcelain;
const STEEL = MaterialType.Steel;

describe('withMaterialName', () => {
  it('puts the material before the name', () => {
    expect(withMaterialName('Dinner Plate', PORCELAIN)).toBe('Porcelain Dinner Plate');
    expect(withMaterialName('Salvage (100)', STEEL)).toBe('Steel Salvage (100)');
  });

  it('never doubles a material the name already holds', () => {
    expect(withMaterialName('Salvaged Steel', STEEL)).toBe('Steel Salvaged');
    expect(withMaterialName('Steel Dinner Plate', STEEL)).toBe('Steel Dinner Plate');
    expect(withMaterialName(withMaterialName('Dinner Plate', STEEL), STEEL)).toBe('Steel Dinner Plate');
  });

  it('leaves a name with no material, an unknown id, or nothing to name', () => {
    expect(withMaterialName('Dinner Plate', undefined)).toBe('Dinner Plate');
    expect(withMaterialName('Dinner Plate', 0)).toBe('Dinner Plate');
    expect(withMaterialName('Dinner Plate', 9999)).toBe('Dinner Plate');
    expect(withMaterialName('', STEEL)).toBe('');
  });

  it('applies to the singular and the plural form', () => {
    expect(getAppropriateName('Dinner Plate', undefined, 1, PORCELAIN)).toBe('Porcelain Dinner Plate');
    expect(getAppropriateName('Dinner Plate', undefined, 3, PORCELAIN)).toBe('Porcelain Dinner Plates');
    expect(getPluralName('Vial', 'Vials of Dye', STEEL)).toBe('Steel Vials of Dye');
  });
});

describe('the views that name an object', () => {
  const item = { name: 'Dinner Plate', materialType: PORCELAIN };

  it('the inventory and toolbar tooltip, single and stacked', () => {
    expect(itemTooltipText(item.name, undefined, 1, item.materialType)).toBe('Porcelain Dinner Plate');
    expect(itemTooltipText(item.name, undefined, 3, item.materialType)).toBe('3 Porcelain Dinner Plates');
  });

  it('the hover tooltip over an object on the ground', () => {
    expect(worldHoverTooltipText(item, true)).toBe('Porcelain Dinner Plate');
  });

  it('the assess window title, for a world object and a carried or contained item', () => {
    expect(examineHeaderTitle(resolveExamineHeader(1, item, null, undefined), 1)).toBe('Porcelain Dinner Plate');
    expect(examineHeaderTitle(resolveExamineHeader(1, null, item, undefined), 1)).toBe('Porcelain Dinner Plate');
    expect(examineHeaderTitle(resolveExamineHeader(1, null, item, undefined), 3)).toBe('3 Porcelain Dinner Plates');
  });

  it('the item hover card', () => {
    expect(composeItemPopoverInfo(5, undefined, { held: item }, []).title).toBe('Porcelain Dinner Plate');
  });

  it('the use-with target line', () => {
    const target = resolveUseTarget(5, { playerGuid: 1, playerName: 'Aun', held: () => item, others: [] });
    expect(target?.name).toBe('Porcelain Dinner Plate');
  });

  it('the trade list row keeps the material beside the stored name', () => {
    expect(tradeItemEntryFor(5, item, true)).toMatchObject({ name: 'Dinner Plate', materialType: PORCELAIN });
  });

  it('an open corpse or chest keeps the material, and the stored name stays raw', () => {
    const tracker = new OpenContainerTracker();
    tracker.viewContents(100, []);
    tracker.trackStoredItem(5, { name: 'Dinner Plate', materialType: PORCELAIN, iconDid: 0, stackSize: 1 });
    expect(tracker.items()).toEqual([expect.objectContaining({ name: 'Dinner Plate', materialType: PORCELAIN })]);
  });

  it('the stored inventory name is the server name: automation and loot rules match on it', () => {
    const entry = buildInventoryEntry({ name: 'Dinner Plate', materialType: PORCELAIN } as never);
    expect(entry.name).toBe('Dinner Plate');
    expect(entry.materialType).toBe(PORCELAIN);
  });
});

describe('the notices that name an object', () => {
  it('a shield beside a weapon that keeps it off', () => {
    const twoHander = { id: 0x80000010, name: 'Dinner Plate', materialType: PORCELAIN, slot: EquipMask.TwoHanded, validLocations: EquipMask.TwoHanded, combatUse: CombatUse.TwoHanded };
    const ctx = { playerId: 1, equipped: [twoHander], inCombat: false, readyRefusal: null } as unknown as PaperdollWearContext;
    const out = autoWieldPrecheck({ id: 0x80000021, name: 'Round Shield', validLocations: EquipMask.Shield }, ctx);
    expect(out).toMatchObject({ kind: 'refused', notice: expect.stringContaining('Porcelain Dinner Plate') });
    expect(twoHander.name).toBe('Dinner Plate');
  });

  it('a placement notice for a ground, chest or corpse item, stacked or single', () => {
    const at = { inTrade: false, inOpenContainer: false };
    const world = { name: 'Dinner Plate', materialType: PORCELAIN };
    expect(placementObjectFromRecords(1, { world }, at)!.name).toBe('Porcelain Dinner Plate');
    const stack = { name: 'Dinner Plate', pluralName: 'Dinner Plates', stackSize: 3, materialType: PORCELAIN };
    expect(placementObjectFromRecords(2, { created: stack }, at)!.name).toBe('Porcelain Dinner Plates');
  });

  it('a toolbar shortcut refusal and duplicate line', () => {
    const bar = new ItemShortcutRestorer(() => {});
    const item = { name: 'Dinner Plate', materialType: PORCELAIN };
    expect(bar.createShortcutToItem(5, 0, { owned: false, eligible: false, name: item.name, item }, true, false))
      .toContain('Porcelain Dinner Plate');
    const owned = { owned: true, name: item.name, item };
    expect(bar.createShortcutToItem(5, 0, owned, true, false)).toBeNull();
    expect(bar.createShortcutToItem(5, -1, owned, true, false)).toContain('Porcelain Dinner Plate');
  });
});

describe('the object manager keeps the wire material', () => {
  it('on a create and on a re-sent create of the same instance', () => {
    const { som } = makeSom();
    const data = { guid: 0x80000100, name: 'Dinner Plate', materialType: PORCELAIN, weenieClassId: 1, timestamps: [0, 0, 0, 0, 0, 0, 0, 0, 7] };
    som.createObject(data as never);
    expect(som.getObject(data.guid)!.materialType).toBe(PORCELAIN);
    som.createObject({ ...data, materialType: 1 } as never);
    expect(som.getObject(data.guid)!.materialType).toBe(1);
  });
});
