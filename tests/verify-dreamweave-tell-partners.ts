/** Who /reply and /retell answer (dreamweave/chat/tellPartners.ts): players only, per character, by name in DreamWeave. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TellPartners } from '../packages/renderer/src/dreamweave/chat/tellPartners.js';
import { setEdition } from '../packages/renderer/src/dreamweave/edition.js';

const ASHA = 0x50000010;
const NPC = 0x80000001;

describe('TellPartners', () => {
  let me: number | null = 0x50000001;
  beforeEach(() => { me = 0x50000001; setEdition({ edition: 'dreamweave', features: { automation: false } }); });
  afterEach(() => { setEdition({ edition: 'webac', features: { automation: true } }); });

  it('starts with nobody to answer', () => {
    const p = new TellPartners(() => me);
    expect([p.tellerGuid, p.tellerName, p.telleeName, p.replyTellName()]).toEqual([0, '', '', null]);
  });

  it('a player who tells us is answered by name, and an NPC tell after it does not take over', () => {
    const p = new TellPartners(() => me);
    p.heard('Asha', ASHA);
    p.heard('Town Crier', NPC);
    expect([p.tellerGuid, p.tellerName, p.replyTellName()]).toEqual([ASHA, 'Asha', 'Asha']);
  });

  it('both names last while the character does (a reconnect too); another character starts with nobody', () => {
    const p = new TellPartners(() => me);
    p.heard('Asha', ASHA);
    p.told('Bob');
    expect([p.replyTellName(), p.telleeName]).toEqual(['Asha', 'Bob']);
    me = 0x50000002;
    expect([p.tellerGuid, p.tellerName, p.telleeName, p.replyTellName()]).toEqual([0, '', '', null]);
  });

  it('the @monarch and @patron speakers are kept apart from the teller, and per character too', () => {
    const p = new TellPartners(() => me);
    p.heard('Asha', ASHA);
    p.spoke('monarch', 'Borelean');
    p.spoke('patron', 'Celdon');
    expect([p.nameFor('reply'), p.nameFor('monarch'), p.nameFor('patron')]).toEqual(['Asha', 'Borelean', 'Celdon']);
    me = 0x50000002;
    expect([p.nameFor('reply'), p.nameFor('monarch'), p.nameFor('patron')]).toEqual(['', '', '']);
  });

  it('outside DreamWeave the reply stays by guid', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const p = new TellPartners(() => me);
    p.heard('Asha', ASHA);
    expect([p.tellerGuid, p.tellerName, p.replyTellName()]).toEqual([ASHA, 'Asha', null]);
  });
});
