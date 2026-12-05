/**
 * BUG.self-heal-hourglass - after a self-heal the cursor stuck on the hourglass (owner report, 2026-12-04).
 *
 * A double-click on our own body ran sendUseActionNow(ownGuid). Our own character has no ServerObject and no kept
 * CreateObject, so the subject lookup found nothing and main.ts sent the Use blindly; ACE never answers a Use of
 * the player's own guid with a UseDone (the MoveTo toward the mover's own physics object never completes), so the
 * +1 the send raised on the busy count (ItemHolder::UseObject @ 00588a80's IncrementBusyCount) was never released.
 * Retail knows its own weenie (ItemUseable No), and UseObject ends at `param_1 == GetPlayerID()`: no Use is sent.
 * It still runs CPlayerSystem::UsingItem first, whose IsOwnedByPlayer && IsContainer branch opens the main pack in
 * the inventory (the same thing a shortcut-bar use of the pack does, main.ts's pack-shortcut path), so a
 * double-click on our own body sends nothing AND opens the pack.
 *
 * Driven through resolveUseAction, the function main.ts's sendUseActionNow calls for its subject lookup, decision and
 * UsingItem effects, with the real BusyCount. main.ts itself cannot be imported by a test and a source scan of it is
 * a banned new source-grep test (tests/verify-test-suite-hygiene.ts), so the one call that hands it
 * aceCharGuid is covered by tsc and by the live check, not here.
 *
 * The non-self expectations are literal values computed by running origin/main's inline useSubjectFor body (main.ts,
 * the closure in main() just above `sendUseActionNow`) over the same fixtures, not by the extracted function.
 */
import { describe, it, expect } from 'vitest';
import { useSubjectFor, selfUseSubject, resolveUseAction, type UseSubjectSources, type UseRecordLike } from '../packages/renderer/src/input/UseSubjectFor';
import type { UseObjectContext } from '../packages/renderer/src/input/UseObject';
import { BusyCount } from '../packages/renderer/src/ui/BusyCount';
import { GameActionType } from '../packages/network/src/GameActionType';

const ME = 0x50000001;

/** Our character's records as main.ts holds them: nothing at all for ourselves. */
function sources(over: Partial<UseSubjectSources> = {}): UseSubjectSources {
  return {
    playerGuid: ME, playerName: 'Healer',
    ownedItem: () => null, storedItem: () => null, worldObject: () => null, record: () => null,
    componentPackWcids: new Set(),
    ...over,
  };
}

const ctx = (): UseObjectContext => ({
  playerGuid: ME, groundObject: 0, allowSelection: false, skipDetermine: false, selectedGuid: ME,
  attackable: true, peaceMode: true, confirmVolatileRare: false, selectionCompatible: false,
  combatStance: null, advancedCombatUI: false, autoCreateShortcuts: false,
});

/** main.ts's sendUseActionNow tail: a 'blind' action or a 'use' / 'confirm' decision puts a Use on the wire. */
function doubleClick(guid: number, src: UseSubjectSources) {
  const busy = new BusyCount(() => {});
  let sent = 0;
  const send = (): void => { sent++; busy.noteActionSent(GameActionType.Use); };
  const action = resolveUseAction(guid, src, ctx);
  if (action.kind === 'blind') send();
  else if (action.decision.kind === 'use' || action.decision.kind === 'confirm') send();
  return { sent, busy, action };
}

describe('BUG.self-heal-hourglass: a Use of our own body is never sent', () => {
  it('our own guid has a subject even though no record holds it', () => {
    const s = useSubjectFor(ME, sources());
    expect(s).not.toBeNull();
    expect(s).toEqual(selfUseSubject(ME, 'Healer'));
  });

  it('double-clicking our own body sends nothing and leaves the busy count at 0', () => {
    const { sent, busy, action } = doubleClick(ME, sources());
    expect(sent).toBe(0);
    expect(busy.busy).toBe(false);
    expect(action.kind).toBe('decided');
    if (action.kind === 'decided') expect(action.decision).toEqual({ kind: 'silent' });
  });

  it('the decision is silent in every stance and attackable state', () => {
    for (const over of [{}, { peaceMode: false }, { attackable: false }, { peaceMode: false, attackable: false }]) {
      const a = resolveUseAction(ME, sources(), () => ({ ...ctx(), ...over }));
      expect(a.kind === 'decided' && a.decision).toEqual({ kind: 'silent' });
    }
  });

  it('retail side effect kept: UsingItem opens the main pack, and nothing else', () => {
    const a = resolveUseAction(ME, sources(), ctx);
    expect(a.kind === 'decided' && a.usingItem).toEqual({ autoWieldLeft: false, openContainer: true, createShortcut: false });
  });

  it('control: a use-able world object we know still sends its Use (the gate is not just closed)', () => {
    const lever = { name: 'Lever', usable: 0x20 /* Remote */, itemType: 0x80, objectDescFlags: 0x4 /* Stuck: not a pick-up */ };
    const { sent, busy } = doubleClick(0x7a000001, sources({ worldObject: () => lever }));
    expect(sent).toBe(1);
    expect(busy.busy).toBe(true);
  });

  it('control: an object nothing knows still takes the blind send (its UseDone is the server\'s)', () => {
    const { sent, action } = doubleClick(0x7a000002, sources());
    expect(sent).toBe(1);
    expect(action).toEqual({ kind: 'blind' });
  });

  it('before login (no player guid) nothing is mistaken for ourselves', () => {
    expect(useSubjectFor(0, sources({ playerGuid: null }))).toBeNull();
  });
});

describe('the extraction of useSubjectFor from main.ts changed nothing for any other guid (values from origin/main\'s body)', () => {
  const KIT = 0x70000001, PACK = 0x70000002, SWORD = 0x70000003, STASHED = 0x70000004, LEVER = 0x7a000001, REC = 0x7a000002;
  const inv: Record<number, Record<string, unknown>> = {
    [KIT]: { id: KIT, name: 'Healing Kit', containerId: ME, itemType: 0x1000, usable: 0x00080008, objectDescFlags: 0x10, itemsCapacity: 0, combatUse: 0, validLocations: 0 },
    [PACK]: { id: PACK, name: 'Side Pack', containerId: ME, itemType: 0x200, usable: 56, itemsCapacity: 24, objectDescFlags: 0x800000 },
  };
  const worn = [{ id: SWORD, name: 'Sword', slot: 0x100000, containerId: ME, itemType: 0x1, combatUse: 1, validLocations: 0x100000, usable: 4, objectDescFlags: 0 }];
  const stash: Record<number, Record<string, unknown>> = {
    [STASHED]: { id: STASHED, name: 'Stored Gem', containerId: 0x7a000010, itemType: 0x800, usable: 8, objectDescFlags: 0 },
  };
  const world: Record<number, UseRecordLike> = {
    [LEVER]: { name: 'Lever', wielderId: 0, objectDescFlags: 0x4, itemsCapacity: 0, containersCapacity: 0, itemType: 0x80, wieldedLocation: 0, usable: 0x20, weenieClassId: 500 },
  };
  const recs: Record<number, UseRecordLike> = {
    [REC]: { name: 'Chest Item', containerId: 0x7a000010, objectDescFlags: 0x8, itemsCapacity: 3, itemType: 0x10, combatUse: 0, validLocations: 0x80, usable: 8, weenieClassId: 15271 },
  };
  const src = sources({
    ownedItem: (g) => worn.find((e) => e.id === g) ?? (inv[g] as never),
    storedItem: (g) => stash[g] as never,
    worldObject: (g) => world[g],
    record: (g) => recs[g],
    componentPackWcids: new Set([15271]),
  });

  it('a carried item', () => {
    expect(useSubjectFor(KIT, src)).toEqual({
      guid: KIT, name: 'Healing Kit', containerId: ME, wielderId: 0, bitfield: 16, itemsCapacity: 0, containersCapacity: 0,
      itemType: 4096, combatUse: 0, validLocations: 0, location: 0, useability: 524296, ownedByPlayer: true, isPlayer: false,
    });
  });

  it('a side pack keeps its capacity', () => {
    expect(useSubjectFor(PACK, src)).toEqual({
      guid: PACK, name: 'Side Pack', containerId: ME, wielderId: 0, bitfield: 8388608, itemsCapacity: 24, containersCapacity: 0,
      itemType: 512, combatUse: 0, validLocations: 0, location: 0, useability: 56, ownedByPlayer: true, isPlayer: false,
    });
  });

  it('a worn item is wielded by us and in no container', () => {
    expect(useSubjectFor(SWORD, src)).toEqual({
      guid: SWORD, name: 'Sword', containerId: 0, wielderId: ME, bitfield: 0, itemsCapacity: 0, containersCapacity: 0,
      itemType: 1, combatUse: 1, validLocations: 1048576, location: 1048576, useability: 4, ownedByPlayer: true, isPlayer: false,
    });
  });

  it('an item we stored in a chest is the same weenie, no longer ours', () => {
    expect(useSubjectFor(STASHED, src)).toEqual({
      guid: STASHED, name: 'Stored Gem', containerId: 0x7a000010, wielderId: 0, bitfield: 0, itemsCapacity: 0, containersCapacity: 0,
      itemType: 2048, combatUse: 0, validLocations: 0, location: 0, useability: 8, ownedByPlayer: false, isPlayer: false,
    });
  });

  it('a world object', () => {
    expect(useSubjectFor(LEVER, src)).toEqual({
      guid: LEVER, name: 'Lever', containerId: 0, wielderId: 0, bitfield: 4, itemsCapacity: 0, containersCapacity: 0,
      itemType: 128, combatUse: 0, validLocations: 0, location: 0, useability: 32, ownedByPlayer: false, isPlayer: false, componentPack: false,
    });
  });

  it('an object that only has a kept CreateObject (no world object), with its component-pack flag', () => {
    expect(useSubjectFor(REC, src)).toEqual({
      guid: REC, name: 'Chest Item', containerId: 0x7a000010, wielderId: 0, bitfield: 8, itemsCapacity: 3, containersCapacity: 0,
      itemType: 16, combatUse: 0, validLocations: 128, location: 0, useability: 8, ownedByPlayer: false, isPlayer: true, componentPack: true,
    });
  });

  it('an unknown guid', () => {
    expect(useSubjectFor(0x7a000099, src)).toBeNull();
  });
});
