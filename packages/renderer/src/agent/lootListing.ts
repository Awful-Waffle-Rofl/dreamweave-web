/**
 * DreamWeave fork: what an open container's listing takes from an item's object description (its CreateObject), so the
 * loot rules can judge it without examining it. Value and burden are the whole stack's (ACE Stackable.cs: unit times
 * stack size), the same numbers an examination reports.
 */
export interface LootListingFields { wcid?: number; value?: number; burden?: number; iconUnderlayDid?: number }

export function lootListingFields(record: { weenieClassId?: number; value?: number; burden?: number; iconUnderlayId?: number } | null): LootListingFields {
  if (!record) return {};
  return {
    ...(record.weenieClassId ? { wcid: record.weenieClassId } : {}),
    // The server leaves a value or burden of 0 out (the parser then reads 0), so 0 is "not said": examine for it.
    ...(record.value ? { value: record.value } : {}),
    ...(record.burden ? { burden: record.burden } : {}),
    // It sends every underlay an item has, and an examination never reports one: none here is none.
    iconUnderlayDid: record.iconUnderlayId ?? 0,
  };
}

/** One item of the open container as the agent lists it, from the container's row and the item's object description. */
export function lootListingItem(
  item: { guid: number; name: string; uiEffects?: number; stackSize?: number; itemType?: number },
  record: (NonNullable<Parameters<typeof lootListingFields>[0]> & { objectDescFlags?: number }) | null,
): LootListingFields & { guid: number; name: string; uiEffects?: number; stack?: number; itemType?: number; objectDescFlags?: number } {
  const flags = record?.objectDescFlags;
  return {
    guid: item.guid >>> 0, name: item.name, ...lootListingFields(record),
    ...(item.uiEffects ? { uiEffects: item.uiEffects } : {}), ...(item.stackSize ? { stack: item.stackSize } : {}),
    ...(item.itemType ? { itemType: item.itemType } : {}), ...(flags ? { objectDescFlags: flags } : {}),
  };
}
