/**
 * The shared builder context (Examine window and popover) and the popover's viewer snapshot.
 *
 * Context: expected values are the examine text the builder printed through the old inline context in main.ts
 * (a Shield-armor line that reads the viewer's skill, the weenie fields' first-non-zero rule, the hooked-item flag),
 * not a comparison of the new function with itself.
 *
 * Snapshot: ACE ids (attribute 3 = Quickness, vital 3 = MaxStamina, vital 5 = MaxMana) against a real PlayerState
 * whose stats are all different, so a swapped id shows.
 */
import { describe, expect, it } from 'vitest';
import { AttributeSystem, VitalId } from '@ac/shared';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.js';
import { buildItemAppraisalContext } from '../packages/renderer/src/dreamweave/ui/itemPopover/appraisalContext.js';
import { buildItemAppraisalText } from '../packages/renderer/src/ui/examine/ItemAppraisalText.js';
import { viewerSnapshotFrom } from '../packages/renderer/src/dreamweave/ui/itemPopover/viewerSnapshot.js';
import { composeItemPopoverInfo } from '../packages/renderer/src/dreamweave/ui/itemPopover/wireItemPopover.js';
import { fixtureByName } from './_harness/itemPopoverFixtures.js';

const lines = (text: ReturnType<typeof buildItemAppraisalText>): string[] => text.runs.map((r) => r.text);

describe('buildItemAppraisalContext', () => {
  const shield = fixtureByName('shield');

  it('theShieldLineReadsTheViewersSkill_goldenFromTheOldInlineContext', () => {
    const ctx = buildItemAppraisalContext(shield.data, {
      weenieSources: [{ validLocations: 0x200000 }], viewerShieldSkill: { current: 200, advancementClass: 2 }, noNetherDamage: false, resolvers: {},
    });
    expect(lines(buildItemAppraisalText(shield.data, ctx))).toContain('Effective Shield Level : 100 (with Shield skill)');
    const other = buildItemAppraisalContext(shield.data, {
      weenieSources: [{ validLocations: 0x200000 }], viewerShieldSkill: { current: 400, advancementClass: 3 }, noNetherDamage: false, resolvers: {},
    });
    expect(lines(buildItemAppraisalText(shield.data, other))).not.toContain('Effective Shield Level : 100 (with Shield skill)');
  });

  it('weenieFields_firstNonZeroAcrossTheSourcesInTheOrderGiven', () => {
    const ctx = buildItemAppraisalContext(shield.data, {
      weenieSources: [null, { validLocations: 0, itemsCapacity: 24 }, { validLocations: 0x100000 }, { validLocations: 0x200000 }], noNetherDamage: false, resolvers: {},
    });
    expect(ctx.weenie).toMatchObject({ validLocations: 0x100000, itemsCapacity: 24, isHooked: false });
  });

  it('noSources_isNoWeenie_andTheSuccessFlagDefaultsToTrue', () => {
    const ctx = buildItemAppraisalContext({ guid: 1, flags: 0 }, { weenieSources: [undefined, false], noNetherDamage: true, resolvers: {} });
    expect(ctx.weenie).toBeUndefined();
    expect(ctx.appraisalSuccess).toBe(true);
    expect(ctx.noNetherDamage).toBe(true);
    expect(buildItemAppraisalContext({ guid: 1, flags: 0, success: false }, { weenieSources: [], noNetherDamage: false, resolvers: {} }).appraisalSuccess).toBe(false);
  });

  it('aHookProfileMarksTheWeenieHooked', () => {
    const ctx = buildItemAppraisalContext(
      { guid: 1, flags: 0, hookProfile: { hookFlags: 0, validLocations: 0, ammoType: 0 } as never },
      { weenieSources: [{ validLocations: 1 }], noNetherDamage: false, resolvers: {} },
    );
    expect(ctx.weenie?.isHooked).toBe(true);
  });
});

describe('viewerSnapshotFrom', () => {
  const skillBase = (name: string, a1: number, a2: number) => ({
    description: '', name, iconId: 0, trainedCost: 0, specializedCost: 0, category: 0, chargenUse: 0, minLevel: 1,
    formula: { w: 0, x: 1, y: 1, z: 1, attr1: a1, attr2: a2 }, upperBound: 0, lowerBound: 0, learnMod: 0,
  });

  const make = () => {
    const ps = new PlayerState();
    (ps as unknown as { attributes: AttributeSystem }).attributes = new AttributeSystem({ strength: 11, endurance: 22, coordination: 33, quickness: 44, focus: 55, self: 66 });
    ps.level = 37;
    ps.heritage = 3;
    const table = { skills: new Map<number, unknown>([[45, skillBase('Heavy', 1, 4)], [48, skillBase('Shield', 3, 4)]]) };
    return { ps, table };
  };

  it('attributes_useAceIds_quicknessIs3AndCoordinationIs4', () => {
    const { ps, table } = make();
    const snap = viewerSnapshotFrom(ps as never, table);
    expect([...snap.attributes.keys()]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(snap.attributes.get(1)!.base).toBe(11);
    expect(snap.attributes.get(2)!.base).toBe(22);
    expect(snap.attributes.get(3)!.base).toBe(44); // ACE PropertyAttribute.Quickness
    expect(snap.attributes.get(4)!.base).toBe(33); // ACE PropertyAttribute.Coordination
    expect(snap.attributes.get(5)!.base).toBe(55);
    expect(snap.attributes.get(6)!.base).toBe(66);
    expect(snap.attributes.get(3)!.current).toBe(ps.getAttributeCurrent(3 as never));
  });

  it('vitals_useAceMaxIds_1_3_5_forHealthStaminaMana', () => {
    const { ps, table } = make();
    const snap = viewerSnapshotFrom(ps as never, table);
    expect([...snap.vitals.keys()]).toEqual([1, 3, 5]);
    expect(snap.vitals.get(1)!.max).toBe(ps.getVitalMaxNoVitae(VitalId.Health));
    expect(snap.vitals.get(3)!.max).toBe(ps.getVitalMaxNoVitae(VitalId.Stamina));
    expect(snap.vitals.get(5)!.max).toBe(ps.getVitalMaxNoVitae(VitalId.Mana));
    expect(snap.vitals.get(5)!.base).toBe(ps.getVitalBaseMax(VitalId.Mana));
    // The three differ, so a swapped id cannot pass by luck.
    expect(new Set([snap.vitals.get(1)!.max, snap.vitals.get(3)!.max, snap.vitals.get(5)!.max]).size).toBe(3);
  });

  it('skills_carryCurrentBaseAndAdvancementClass', () => {
    const { ps, table } = make();
    const snap = viewerSnapshotFrom(ps as never, table);
    expect([...snap.skills.keys()].sort()).toEqual([45, 48]);
    for (const id of [45, 48]) {
      expect(snap.skills.get(id)).toEqual({
        current: ps.getSkillCurrent(id, table.skills as never),
        base: ps.getSkillBase(id, table.skills as never),
        advancementClass: ps.skills.getAdvancementClass(id),
      });
    }
    expect(snap.skills.get(45)!.base).toBeGreaterThan(0);
  });

  it('levelHeritageAndVitae_vitaeIsTheServersMultiplier', () => {
    const { ps, table } = make();
    let snap = viewerSnapshotFrom(ps as never, table);
    expect(snap.level).toBe(37);
    expect(snap.heritageGroup).toBe(3);
    expect(snap.vitae).toBe(1);
    expect(snap.wieldWaived).toBeUndefined(); // the PvP-template flag is not sent to the client
    ps.vitae.setVitaePenalty(0.1);
    snap = viewerSnapshotFrom(ps as never, table);
    expect(snap.vitae).toBeCloseTo(0.9, 10);
    ps.heritage = 0;
    expect(viewerSnapshotFrom(ps as never, table).heritageGroup).toBeUndefined();
  });
});

describe('composeItemPopoverInfo (the card header, as the Examine window composes it)', () => {
  const G = 0x80000010;
  it('aWorldObject_winsOverEveryOtherSource_andCarriesItsStackCount', () => {
    const i = composeItemPopoverInfo(G, undefined,
      { obj: { name: 'Pyreal', iconId: 0x06001000, stackSize: 250 }, held: { name: 'Held', iconDid: 0x06002000 } }, []);
    // SetAppraiseInfo @ 004adae0 names with NAME_APPROPRIATE: a stack reads the plural.
    expect(i.title).toBe("250 Pyreals");
    expect(i.icon).toEqual({ iconId: 0x06001000, overlayId: undefined, underlayId: undefined });
    expect(i.iconSpec).toMatchObject({ iconDid: 0x06001000 });
  });

  it('aPackItem_usesTheHeldRecord', () => {
    const i = composeItemPopoverInfo(G, undefined, { held: { name: 'Steel Sword', iconDid: 0x06002000, itemType: 1 } }, []);
    expect(i.title).toBe('Steel Sword');
    expect(i.icon?.iconId).toBe(0x06002000);
  });

  it('aChestItem_usesTheOpenContainersRow_unlessItsNameIsStillUnknown', () => {
    expect(composeItemPopoverInfo(G, undefined, {}, [{ guid: G, name: 'Gem', iconDid: 0x06003000 }]).title).toBe('Gem');
    expect(composeItemPopoverInfo(G, undefined, {}, [{ guid: G, name: '???', iconDid: 0x06003000 }]).icon).toBeUndefined();
  });

  it('aShopWare_usesItsMerchandiseRow', () => {
    const i = composeItemPopoverInfo(G, undefined, { stock: { name: 'Mana Charm', iconDid: 0x06004000 } }, []);
    expect(i.title).toBe('Mana Charm');
    expect(i.icon?.iconId).toBe(0x06004000);
  });
});
