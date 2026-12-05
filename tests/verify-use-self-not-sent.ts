/**
 * BUG.self-heal-hourglass - after a self-heal the cursor stuck on the hourglass (owner report, 2026-12-04).
 *
 * A double-click on our own body ran sendUseActionNow(ownGuid). Our own character has no ServerObject and no kept
 * CreateObject, so the subject lookup found nothing and main.ts sent the Use blindly; ACE never answers a Use of
 * the player's own guid with a UseDone (the MoveTo toward the mover's own physics object never completes), so the
 * +1 the send raised on the busy count (ItemHolder::UseObject @ 00588a80's IncrementBusyCount) was never released.
 * Retail knows its own weenie (ItemUseable No), and UseObject returns at `param_1 == GetPlayerID()` with nothing sent.
 *
 * Driven through the real subject lookup main.ts now uses, the real decision, and the real BusyCount.
 */
import { describe, it, expect } from 'vitest';
import { useSubjectFor, selfUseSubject, type UseSubjectSources } from '../packages/renderer/src/input/UseSubjectFor';
import { decideUseObject, type UseObjectContext } from '../packages/renderer/src/input/UseObject';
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

/**
 * main.ts's sendUseActionNow tail for one double-click: the subject lookup, a null subject sends the Use blindly,
 * otherwise decideUseObject; a 'use' / 'confirm' decision sends it. Returns what went on the wire and the busy count.
 */
function doubleClick(guid: number, src: UseSubjectSources) {
  const busy = new BusyCount(() => {});
  let sent = 0;
  const send = (): void => { sent++; busy.noteActionSent(GameActionType.Use); };
  const subject = useSubjectFor(guid, src);
  if (!subject) send();
  else {
    const d = decideUseObject(subject, ctx());
    if (d.kind === 'use' || d.kind === 'confirm') send();
  }
  return { sent, busy };
}

describe('BUG.self-heal-hourglass: a Use of our own body is never sent', () => {
  it('our own guid has a subject even though no record holds it', () => {
    const s = useSubjectFor(ME, sources());
    expect(s).not.toBeNull();
    expect(s).toEqual(selfUseSubject(ME, 'Healer'));
  });

  it('double-clicking our own body sends nothing and leaves the busy count at 0', () => {
    const { sent, busy } = doubleClick(ME, sources());
    expect(sent).toBe(0);
    expect(busy.busy).toBe(false);
  });

  it('a peace-mode or combat-mode double-click of our body is silent either way', () => {
    const s = selfUseSubject(ME, 'Healer');
    expect(decideUseObject(s, ctx()).kind).toBe('silent');
    expect(decideUseObject(s, { ...ctx(), peaceMode: false })).toEqual({ kind: 'silent' });
    expect(decideUseObject(s, { ...ctx(), attackable: false })).toEqual({ kind: 'silent' });
  });

  it('control: a use-able world object we know still sends its Use (the gate is not just closed)', () => {
    const lever = { name: 'Lever', usable: 0x20 /* Remote */, itemType: 0x80, objectDescFlags: 0x4 /* Stuck: not a pick-up */ };
    const { sent, busy } = doubleClick(0x7a000001, sources({ worldObject: () => lever }));
    expect(sent).toBe(1);
    expect(busy.busy).toBe(true);
  });

  it('control: an object nothing knows still takes the blind send (its UseDone is the server\'s)', () => {
    const { sent } = doubleClick(0x7a000002, sources());
    expect(sent).toBe(1);
  });

  it('before login (no player guid) nothing is mistaken for ourselves', () => {
    expect(useSubjectFor(0, sources({ playerGuid: null }))).toBeNull();
  });
});
