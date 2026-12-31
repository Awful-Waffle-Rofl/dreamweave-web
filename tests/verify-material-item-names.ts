/**
 * ACCWeenieObject::GetObjectName @ 0058e6e0: an object with a material is
 * named "<material> <name>", with any copy of the material already in the name
 * taken out first. A bag of loot named only "Dinner Plate" did not say what it
 * would salvage into. Display only: the stored name (what loot rules and
 * automation match on) stays as the server sent it.
 */
import { describe, it, expect } from 'vitest';
import { getAppropriateName, getPluralName, withMaterialName, MaterialType } from '../packages/shared/src/index.js';
import { itemTooltipText } from '../packages/renderer/src/ui/HudTooltips.js';
import { worldHoverTooltipText } from '../packages/renderer/src/ui/WorldHoverTooltip.js';
import { examineHeaderTitle, resolveExamineHeader } from '../packages/renderer/src/ui/examineHeader.js';
import { composeItemPopoverInfo } from '../packages/renderer/src/dreamweave/ui/itemPopover/wireItemPopover.js';
import { resolveUseTarget } from '../packages/renderer/src/input/UseTargetObject.js';
import { tradeItemEntryFor } from '../packages/renderer/src/ui/tradeItemEntry.js';
import { OpenContainerTracker } from '../packages/renderer/src/world/OpenContainerTracker.js';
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
