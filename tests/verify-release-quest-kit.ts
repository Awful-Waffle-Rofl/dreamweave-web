// The pure parts of the release check's quest and mule helpers (tools/playtest/release/quest-kit.ts).
import { describe, expect, it } from 'vitest';
import { CASES } from '../tools/playtest/release/cases/index.ts';
import { huntRow } from '../tools/playtest/release/cases/q2.ts';
import { MANSION_REFUSAL } from '../tools/playtest/release/cases/q3.ts';
import { boltEffect, CLIENT_REFUSED } from '../tools/playtest/release/cases/i6.ts';
import { navtoReply } from '../tools/playtest/release/cases/q8.ts';
import type { CaseContext, CaseClients, ReleaseClient } from '../tools/playtest/release/lib.ts';
import { solveSeconds } from '../tools/playtest/release/cases/q9.ts';
import { calm, found, guidArg, isPrivateServer, MULE_LINE, outdoorCell, questSteps, realmId } from '../tools/playtest/release/quest-kit.ts';

describe('outdoorCell', () => {
  it('gives the 24 m cell of a landblock-local point', () => {
    expect(outdoorCell(0xa9b4, 82.8, 11.8)).toBe(0xa9b40019);
    expect(outdoorCell(0x1bc2, 143.2, 68.3)).toBe(0x1bc2002b);
    expect(outdoorCell(0x21b7, 112.0, 161.7)).toBe(0x21b70027);
  });
  it('stays inside the landblock at its edges', () => {
    expect(outdoorCell(0x0001, 192, -1)).toBe(0x00010039);
  });
});

describe('questSteps', () => {
  it('splits the current and the finished steps of a /quest next answer', () => {
    const lines = ['(system) Nexus Crawl', '(system)   [x] Speak with Ned', '(system) [>] Take the Nexus Portal', '  [ ] Use the gateway'];
    expect(questSteps(lines)).toEqual({ current: ['[>] Take the Nexus Portal'], done: ['[x] Speak with Ned'] });
  });
});

describe('shared text', () => {
  it('writes a guid as the number the agent API takes', () => {
    expect(guidArg(0x80001234)).toBe('2147488308');
  });
  it('matches the refusal line the server sends a mule', () => {
    expect(MULE_LINE.test('A mule cannot make quest progress.')).toBe(true);
    expect(MULE_LINE.test('A mule cannot fight.')).toBe(false);
  });
});

describe('the Mansion gem refusal', () => {
  it('is not met by the line the client writes when the gem is used', () => {
    expect(found(['Using the Stamped Allegiance Mansion Gem'], MANSION_REFUSAL)).toBeNull();
  });
  it('is met by the server sentence', () => {
    expect(found(['You are not in an allegiance!'], MANSION_REFUSAL)).toBe('You are not in an allegiance!');
  });
});

describe('navtoReply', () => {
  it('takes the cell of a route', () => {
    expect(navtoReply(['@@T1 q8 navto OK cell=DB760000 x=1 y=2 z=3 realm=0 wcid=23565'])).toMatchObject({ status: 'OK', cell: 'DB760000' });
    expect(navtoReply(['@@T1 q8 navto OK cell=394A0010 x=1 y=2 z=3 realm=0'])).toMatchObject({ status: 'OK', cell: '394A0010' });
  });
  it('does not read a refused route as a route, though it names the cell', () => {
    expect(navtoReply(['@@T1 q8 navto ERR noroute cell=DB760000 realm=0'])).toMatchObject({ status: 'ERR' });
    expect(navtoReply(['@@T1 q8 navto ERR noroute cell=F45A0032 realm=0'])).toMatchObject({ status: 'ERR' });
  });
  it('tells a request to ask again apart, and ignores the command echo', () => {
    expect(navtoReply(['@@T1 q8 navto PEND'])).toMatchObject({ status: 'PEND', cell: null });
    expect(navtoReply(['@test #q8 navto npc 23565'])).toBeNull();
  });
});

describe('the parsers of Q-2 and Q-9', () => {
  it('finds the kill-count row of the monster the hunter named', () => {
    const list = ['Quest Name: HuntCount_NorthCarenziGreaterRabidCarenzi', 'Quest Name: HuntCount_NorthCarenziRabidCarenzi'];
    expect(huntRow(list, 'Drumtaken Greater Rabid Carenzi')).toBe('HuntCount_NorthCarenziGreaterRabidCarenzi');
    expect(huntRow(list, 'Drumtaken Savage Carenzi')).toBeNull();
  });
  it('reads the time to the next solve in seconds', () => {
    expect(solveSeconds('Can Solve: In 0 days, 19 hours, 59 minutes and, 59 seconds. (2027-01-01)')).toBe(71999);
    expect(solveSeconds('Can Solve: Immediately')).toBeNull();
  });
});

describe('realmId', () => {
  it('reads the realm of the last [REALM] line', () => {
    expect(realmId(['[REALM] id=1 inst=0 eph=0 name=Marketplace', 'x', '[REALM] id=0 inst=0 eph=0 name=Base World'])).toBe(0);
    expect(realmId(['Teleporting to realm Base World...'])).toBeNull();
  });
});

describe('isPrivateServer', () => {
  it('needs the variable only the realm sets, not the ready-made character list', () => {
    expect(isPrivateServer({ AC_REALM_CONTROL: 'http://127.0.0.1:1/s/1' })).toBe(true);
    expect(isPrivateServer({ AC_REALM_CHARACTERS: '/x.json' })).toBe(false);
  });
});

describe("I-6's bolt", () => {
  const SPOT = 0x4fc30025;
  it('counts its hit or resist line', () => {
    expect(boltEffect('Drudge Skulker resists your spell', true, { dead: false, cell: SPOT }, SPOT)).toBe('Drudge Skulker resists your spell');
  });
  it('counts a drudge out of view only while the mage is alive and still there', () => {
    expect(boltEffect(null, false, { dead: false, cell: SPOT }, SPOT)).toBe('the Drudge Skulker is dead');
    expect(boltEffect(null, false, { dead: true, cell: SPOT }, SPOT)).toBeNull();
    expect(boltEffect(null, false, { dead: false, cell: 0x01f50257 }, SPOT)).toBeNull();
    expect(boltEffect(null, true, { dead: false, cell: SPOT }, SPOT)).toBeNull();
  });
});

describe("I-6's blocked rule", () => {
  it("matches every refusal of the client's own, and not the line that follows a server refusal", () => {
    expect(CLIENT_REFUSED.test('cast: Flame Bolt I not cast: no line of fire to Drudge Skulker (4.9 m away): Life Stone 0.9 m from you')).toBe(true);
    expect(CLIENT_REFUSED.test('cast: Flame Bolt I not cast: out of range: Drudge Skulker is 90 m away')).toBe(true);
    expect(CLIENT_REFUSED.test('cast: Flame Bolt I not cast at Drudge Skulker')).toBe(false);
  });
});

describe('the restore of @attackable', () => {
  /** calm() against a server that answers `@attackable on` with `answer`; gives the restore's outcome. */
  const restore = async (answer: string[]): Promise<unknown> => {
    let undo: ((c: CaseClients) => Promise<unknown>) | undefined;
    const staff = { send: async (text: string) => (text === '@attackable off' ? ['Monsters will only attack you if provoked by you first.'] : answer) } as unknown as ReleaseClient;
    const ctx = { restore: (_label: string, fn: (c: CaseClients) => Promise<unknown>) => { undo = fn; }, require: () => {} } as unknown as CaseContext;
    await calm(ctx, staff);
    return undo!({ staff } as unknown as CaseClients);
  };
  it('passes on the server sentence', async () => {
    await expect(restore(['Monsters will attack you normally.'])).resolves.toBeUndefined();
  });
  it('fails without an answer, also on the sentence of the other state', async () => {
    await expect(restore([])).rejects.toThrow('was not answered');
    await expect(restore(['Monsters will only attack you if provoked by you first.'])).rejects.toThrow('was not answered');
  });
});

describe('the quest cases', () => {
  it('are in the registry with the clients they drive', () => {
    const needs = Object.fromEntries(CASES.map((c) => [c.id, c.needs.clients]));
    expect(needs['C-1']).toEqual(['staff', { role: 'plain', as: 'mule', maxLevel: 50 }, { role: 'plain', as: 'control' }]);
    expect(needs['Q-1']).toEqual(['staff', { role: 'plain', level: 150 }]);
    expect(needs['Q-3']).toEqual(['staff', 'plain']);
    expect(needs['I-6']).toEqual(['staff', { role: 'staff', as: 'mage' }]);
    expect(needs['Q-8']).toEqual(['staff']);
  });
});
