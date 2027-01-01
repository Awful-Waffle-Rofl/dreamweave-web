/** Release check: the pure parts of the Thread helper (tools/playtest/release/thread.ts) and of the Speed claim helper (speed.ts). */
import { describe, expect, it } from 'vitest';
import { isVaultIndexRead, ownIndexReads, parseLogged, storeReloaded } from '../tools/playtest/release/cases/c4.ts';
import { deletedOther } from '../tools/playtest/release/cases/t3.ts';
import { pickReady, type ReadyCharacter } from '../tools/playtest/release/ready.ts';
import { paidMarks, paidOutAnswer, seasonIsNow } from '../tools/playtest/release/speed.ts';
import {
  aroundPillar, ENTER_LINE, lureHonoured, walkVerdict, GEM_ANSWER, groupPortals, localOf, measurePortals, parseBankedNotes, parseEntries, parseOpened, parsePointAt, parseRuns, placeOf, REENTER_LINE,
  SHELTER_RETURN_LINE, type Obj,
} from '../tools/playtest/release/thread.ts';

const layer = (guid: number, x: number, y: number, z: number, wcid = 1002645): Obj => ({ guid, name: 'portal', wcid, cell: 0x01500101, x, y, z });

describe('Thread helper parsers', () => {
  it('reads the rows of @dd list, several to one chat line', () => {
    const rows = parseRuns([
      '(broadcast) 0x0A0000F1 marauders_lair owner=+Realmadmin roster=1 Active trash=0/40 (need 30) boss=alive\n0x0A0000F2 filos_doom owner=Relcheck Abcdefg roster=1 Cleared trash=1/2',
    ]);
    expect(rows).toEqual([
      { instance: '0x0A0000F1', dungeon: 'marauders_lair', owner: '+Realmadmin', state: 'Active' },
      { instance: '0x0A0000F2', dungeon: 'filos_doom', owner: 'Relcheck Abcdefg', state: 'Cleared' },
    ]);
    expect(parseRuns(['No live runs.'])).toEqual([]);
  });

  it('reads a gem\'s entries, and gives null without them', () => {
    expect(parseEntries('Dungeon: Any\nEntries: 2 of 3\nBound.')).toEqual({ have: 2, of: 3 });
    expect(parseEntries('Dungeon: Any')).toBeNull();
  });

  it('reads the point @dd encounter place answers with', () => {
    expect(parsePointAt('Queued defense (defense) at 0x0150019A (30, -40.5, -6), 22.1 m from you.')).toEqual({ cell: 0x0150019a, x: 30, y: -40.5, z: -6 });
    expect(parsePointAt('No point fits defense (3 candidate(s): none).')).toBeNull();
  });

  it('takes the newest Promissory Note balance', () => {
    expect(parseBankedNotes(['Promissory Notes: 1', 'Pyreals: 0 | Promissory Notes: 1,204 | Marks: 0'])).toBe(1204);
    expect(parseBankedNotes(['Pyreals: 5'])).toBeNull();
  });

  it('matches the lines a gem use answers with', () => {
    const first = 'The Thread Gem opens a way into Marauder\'s Lair. It will bring you back 3 more time(s) while the dungeon stands.';
    const again = 'You step back into Marauder\'s Lair. Entries left: 2.';
    const shelter = 'You step back into the Thread. You left it for the World Event, so this return costs you nothing.';
    for (const line of [first, again, shelter, 'Threads are not enabled on this server.']) expect(line).toMatch(GEM_ANSWER);
    expect(ENTER_LINE.exec(first)?.[2]).toBe('3');
    expect(REENTER_LINE.exec(again)?.[2]).toBe('2');
    expect(REENTER_LINE.test(shelter)).toBe(false);
    expect(SHELTER_RETURN_LINE.test(shelter)).toBe(true);
    expect(SHELTER_RETURN_LINE.test(again)).toBe(false);
  });

  it('reads the marks Odda Cray says he pays', () => {
    const lines = ['Pace-Master Odda Cray tells you, "Under 8:00. That is a mark, and marks are paid. Take these."', 'Under 7:00. You have stopped reading the walls and started running them. Take these.', 'Under 6:00. There is no line under that one, and there will not be while this season stands.', '8:00 buys you a hearing. 6:00 makes you a name.'];
    expect(paidMarks(lines)).toEqual(['8:00', '7:00', '6:00']);
  });
});

describe('Pillar portal measurement', () => {
  const two = [layer(1, 10, 10, -4.5), layer(2, 10.4, 10.2, -4.5, 1002644), layer(3, 30, 10, -4.5), layer(4, 31, 10, -4.5), { ...layer(5, 10, 10, -4.5), wcid: 1003601 }];

  it('groups the layers into portals and takes the floor under them', () => {
    expect(groupPortals(two)).toEqual([
      { cell: 0x01500101, x: 10.2, y: 10.1, floorZ: -6, layers: 2 },
      { cell: 0x01500101, x: 30.5, y: 10, floorZ: -6, layers: 2 },
    ]);
  });

  it('keeps a portal on the next floor apart from one above it', () => {
    expect(groupPortals([layer(1, 10, 10, -4.5), layer(2, 10, 10, 1.5)]).map((p) => p.floorZ)).toEqual([-6, 0]);
  });

  it('measures height against the pillar and the distance to the nearest exit', () => {
    const rows = measurePortals({ x: 10, y: 0, z: -6 }, groupPortals(two), [{ x: 10.2, y: 13.1, z: -6 }, { x: 90, y: 90, z: -6 }]);
    expect(rows.map((r) => [r.dz, r.fromExit])).toEqual([[0, 3], [0, 20.5]]);
    expect(measurePortals({ x: 10, y: 0, z: 0 }, groupPortals(two), []).map((r) => [r.dz, r.fromExit])).toEqual([[-6, null], [-6, null]]);
  });
});

describe('Positions', () => {
  it('turns global metres into landblock-local ones', () => {
    expect(localOf({ cell: 0x01f50257, x: 192 + 26.4, y: 245 * 192 - 123.3, z: 6 })).toMatchObject({ cell: 0x01f50257, z: 6 });
    const p = localOf({ cell: 0x01f50257, x: 192 + 26.4, y: 245 * 192 - 123.3, z: 6 });
    expect([p.x, p.y].map((n) => Math.round(n * 10) / 10)).toEqual([26.4, -123.3]);
  });

  it('places what is seen by compass bearing, 0 north and 90 east', () => {
    const me = { cell: 0x01500101, x: 10, y: -20, z: -6 };
    const at = (bearing: number): number[] => { const o = placeOf(me, { guid: 1, name: 'x', dist: 5, bearing, dz: 1.5 }); return [o.x, o.y, o.z].map((n) => Math.round(n * 10) / 10); };
    expect(at(0)).toEqual([10, -15, -4.5]);
    expect(at(90)).toEqual([15, -20, -4.5]);
    expect(at(180)).toEqual([10, -25, -4.5]);
  });
});

describe('Looking for portals', () => {
  it('reads how many portals the server says it opened', () => {
    expect(parseOpened('  log: 12:00 E#1 defense: 3 portal(s) opened (15 layer(s), scale 0.3)')).toMatchObject({ portals: 3, layers: 15 });
    expect(parseOpened('Placed: 1')).toBeNull();
  });

  it('visits points 6 to 30 m from the pillar, nearest first, one per 3 m', () => {
    const at = (x: number, z = 0) => ({ cell: 0x01970101, x, y: 0, z });
    expect(aroundPillar([at(40), at(20), at(2), at(9), at(10), at(15, 6)], { x: 0, y: 0, z: 0 }).map((p) => p.x)).toEqual([9, 15, 20]);
  });
});

describe('Lure rule (T-2)', () => {
  const line = (outcome: string, row = 'defense'): string => `(broadcast) Lure: defense:plain:1008702 ${outcome} ${row} (plain Lure); prize rolls paid 0`;

  it('accepts only the Lure placed on its own row', () => {
    expect(lureHonoured(line('placed'), 1008702, 'defense')).toBe(true);
    expect(lureHonoured(line('Returned', '-'), 1008702, 'defense')).toBe(false);
    expect(lureHonoured(line('Lost'), 1008702, 'defense')).toBe(false);
    expect(lureHonoured(line('placed', 'defense_taut'), 1008702, 'defense')).toBe(false);
    expect(lureHonoured(line('placed'), 1008707, 'defense_taut')).toBe(false);
  });
});

describe('Speed claim rules (P-1, P-2)', () => {
  it('takes silence and an intro line as no answer to the second visit', () => {
    expect(paidOutAnswer([])).toBeNull();
    expect(paidOutAnswer(['Approaching Pace-Master Odda Cray', 'Pace-Master Odda Cray tells you, "Three brothers built doors that stand."'])).toBeNull();
    expect(paidOutAnswer(['(tell) Pace-Master Odda Cray tells you, "You have taken the whole ledger from me this season."'])).not.toBeNull();
  });

  it('knows the month a season id is served in', () => {
    expect(seasonIsNow(3202701, new Date('2027-01-31T23:00:00Z'))).toBe(true);
    expect(seasonIsNow(3202701, new Date('2027-02-01T00:00:00Z'))).toBe(false);
  });
});

describe('Vault reload rule (C-4)', () => {
  it('counts only the read of the vault index', () => {
    expect(isVaultIndexRead('SELECT `a`.`id` FROM `account_vault` AS `a` WHERE `a`.`account_Id` = 3')).toBe(true);
    // As `mysql -B` prints a statement of several lines.
    expect(isVaultIndexRead('SELECT `a`.`id`\\nFROM `account_vault` AS `a`\\nWHERE `a`.`account_Id` = 3')).toBe(true);
    // The all-account lists name account_Id too, but not as a condition.
    expect(isVaultIndexRead('SELECT DISTINCT `a`.`account_Id` FROM `account_vault` AS `a` ORDER BY `a`.`account_Id`')).toBe(false);
    expect(isVaultIndexRead('SELECT `a`.`container_Guid` FROM `account_vault` AS `a`')).toBe(false);
    for (const other of ['account_vault_stack', 'account_vault_class', 'account_vault_barrel']) expect(isVaultIndexRead(`SELECT 1 FROM \`${other}\` AS \`a\``)).toBe(false);
  });

  it('counts only this server\'s index reads', () => {
    const rows = parseLogged('7\tace_shard_2\tSELECT 1 FROM `account_vault` AS `a` WHERE `a`.`account_Id` = 3\n9\tace_shard\tSELECT 1 FROM `account_vault` AS `a` WHERE `a`.`account_Id` = 3\n9\tNULL\tSELECT 1 FROM `account_vault` AS `a` WHERE `a`.`account_Id` = 3\n7\tace_shard_2\tSELECT 1 FROM `account_vault_stack` AS `a`');
    expect(ownIndexReads(rows, 'ace_shard_2').count).toBe(1);
    expect(ownIndexReads(rows.slice(1), 'ace_shard_2').count).toBe(0);
  });

  it('needs none on the immediate reopen and at least one after the wait', () => {
    expect(storeReloaded(0, 1)).toBe(true);
    expect(storeReloaded(1, 4)).toBe(false);
    expect(storeReloaded(0, 0)).toBe(false);
  });
});

describe('Walk and client rules', () => {
  it('tells a walk that never moved from one that stopped short', () => {
    const to = { x: 10, y: 0, z: -6 };
    expect(walkVerdict({ x: 0, y: 0 }, { x: 0.4, y: 0, z: -6 }, to)).toBe('never-moved');
    expect(walkVerdict({ x: 0, y: 0 }, { x: 5, y: 0, z: -6 }, to)).toBe('short');
    expect(walkVerdict({ x: 0, y: 0 }, { x: 9, y: 0, z: -6 }, to)).toBe('reached');
    expect(walkVerdict({ x: 0, y: 0 }, { x: 9, y: 0, z: 0 }, to)).toBe('short');
  });

  it('hands no ready-made character to a client that must be new', () => {
    const pool: ReadyCharacter[] = [{ key: 'plain10', account: 'a', password: 'REDACTED', name: 'Tenfold', access: 0, level: 10, mule: false }];
    expect(pickReady(pool, { role: 'plain', as: 'recruit' })?.name).toBe('Tenfold');
    expect(pickReady(pool, { role: 'plain', as: 'recruit', fresh: true })).toBeNull();
  });
});

describe('T-3 filler delete', () => {
  it('stops on an answer that names anything but the filler', () => {
    expect(deletedOther(['Tenfold has deleted 0x80000522:Drudge Prowler'])).toBe('Drudge Prowler');
    expect(deletedOther(['You say on the Audit channel, "Tenfold has deleted 0x80000522:Round Shield"'])).toBe('Round Shield');
    expect(deletedOther(['Tenfold has deleted 0x80000523:Blank Augmentation Gem', 'You say, "Tenfold has deleted 0x80000524:Blank Augmentation Gem"'])).toBeNull();
    expect(deletedOther(['Delete failed. Object not found.'])).toBeNull();
    expect(deletedOther([])).toBeNull();
  });
});
