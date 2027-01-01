/** Release check: the pure part of the Fighting Mule helper (tools/playtest/release/mule.ts). No browser, no server. */
import { describe, expect, it } from 'vitest';
import { bursts, coordsOf, createdLines, globalPlace, groundDistance, healthValue, muleFaults, muleHits, muleName, parseHealth, parseHit, parseStat, parseStatus, tally } from '../tools/playtest/release/mule.ts';

describe('summon damage lines (ACE Pet.FormatDamageMessage)', () => {
  it('reads a typed, a critical, an untyped and a health line', () => {
    expect(parseHit("+Simb Two's Mule hits Drudge Prowler for 42 fire damage!")).toEqual({ attacker: "+Simb Two's Mule", target: 'Drudge Prowler', amount: 42, critical: false, type: 'fire' });
    expect(parseHit("Critical hit! Bob's Mule hits Virindi Observer for 7 electric damage!")).toEqual({ attacker: "Bob's Mule", target: 'Virindi Observer', amount: 7, critical: true, type: 'electric' });
    expect(parseHit("Bob's Wisp hits Drudge Prowler for 3 damage!")?.type).toBeNull();
    expect(parseHit("Bob's Mule hits Drudge Prowler for 12 health damage!")?.type).toBe('health');
    expect(parseHit("(combat) Bob's Mule hits Drudge Prowler for 8 slashing damage!")).toMatchObject({ attacker: "Bob's Mule", type: 'slashing' });
  });

  it('is not fooled by other combat lines', () => {
    expect(parseHit('You hit Drudge Prowler for 5 points of slashing damage!')).toBeNull();
    expect(parseHit('Bob says, "Mule hits hard"')).toBeNull();
    expect(parseHit("Bob's Mule hits Drudge Prowler for many damage!")).toBeNull();
  });

  it('keeps only the named owner mule and sums it up', () => {
    const lines = [
      "Bob's Mule hits Drudge Prowler for 4 fire damage!",
      "Ann's Mule hits Virindi Observer for 9 cold damage!",
      "Bob's Mule hits Virindi Observer for 9 slashing damage!",
      'Your mule returns to your vault.',
    ];
    expect(muleName(' Bob ')).toBe("Bob's Mule");
    expect(tally(muleHits(lines, 'Bob'))).toEqual({ count: 2, targets: ['Drudge Prowler', 'Virindi Observer'], types: ['fire', 'slashing'] });
  });
});

describe('appraisal and status text', () => {
  it('reads health with and without the numbers', () => {
    expect(parseHealth('Drudge\nLevel 8\nStrength: 40\nHealth: 30/55 (54 %)\nStamina: 100/100')).toEqual({ cur: 30, max: 55 });
    expect(parseHealth('Health: 54 %')).toEqual({ pct: 54 });
    expect(parseHealth('Health: ???')).toBeNull();
    expect(healthValue(parseHealth('Health: 54 %'))).toBe(54);
    expect(healthValue(null)).toBeNull();
    expect(parseStat("Bob's Mule\nStrength: 235\nEndurance: 100", 'Strength')).toBe(235);
  });

  it('reads the level line of /mule status', () => {
    expect(parseStatus(['Your Augmented Tumerok mule is level 12 (3,400 XP to level 13).'])).toEqual({ form: 'Augmented Tumerok', level: 12, toNext: 3400 });
    expect(parseStatus(['noise', 'Your Lugian mule is level 50, as high as your highest-level character allows.'])).toEqual({ form: 'Lugian', level: 50, toNext: null });
    expect(parseStatus(['You have no mule summoned.'])).toBeNull();
  });
});

describe('places and bursts', () => {
  it('makes global metres, so a landblock edge is no jump', () => {
    const a = globalPlace(0x10480001, 190, 10, 0);
    const b = globalPlace(0x11480001, 2, 10, 0);
    expect(groundDistance(a, b)).toBeCloseTo(4);
    expect(groundDistance(a, globalPlace(0x10480001, 187, 14, 9))).toBeCloseTo(5);
  });

  it('writes the map coordinates the page walks to', () => {
    expect(coordsOf(32424.8, 34907.9)).toBe('43.500N, 33.153E');
  });

  it('groups the projectiles of one cast and keeps separate casts apart', () => {
    const seen = [
      ...[0, 20, 40, 100, 110, 130, 140, 150].map((t, i) => ({ t: 1000 + t, guid: i, name: 'Ring of Fire', wcid: 1 })),
      { t: 1100, guid: 20, name: 'Flame Bolt', wcid: 2 },
      { t: 4000, guid: 21, name: 'Flame Bolt', wcid: 2 },
    ];
    expect(bursts(seen)).toEqual([{ t: 1000, name: 'Ring of Fire', count: 8 }, { t: 1100, name: 'Flame Bolt', count: 1 }, { t: 4000, name: 'Flame Bolt', count: 1 }]);
  });
});

describe('the Audit channel echo of @create', () => {
  it('gives the ids this character made, and nobody else\'s', () => {
    const lines = [
      'You say on the Audit channel, "+Realmadmin Two has created Drudge Prowler (0x800003E9) at 0x1048001D [85.2 116.4 6.2] -0.000000 0.000000 0.000000 1.000000."',
      '+Simb Two says on the Audit channel, "+Simb Two has created Drudge Prowler (0x800003EA) at 0x1048001D [1 2 3] 0 0 0 1."',
      "+Realmadmin Two's Mule hits Drudge Prowler for 36 fire damage!",
    ];
    expect(createdLines(lines, '+Realmadmin Two')).toEqual([{ name: 'Drudge Prowler', guid: 0x800003e9 }]);
  });
});

describe('server log faults that name a mule', () => {
  const log = [
    "2026-12-31 17:56:36,100 INFO : [CMD_AUDIT] Bob @create 185",
    "2026-12-31 17:56:36,799 ERROR: Landblock 0x1048FFFF.TickMultiThreadedWork: Monster_Tick threw for 0x80000410:Bob's Mule [1003160 - CombatPet]",
    'System.NullReferenceException: Object reference not set to an instance of an object.',
    '   at ACE.Server.WorldObjects.Creature.GetMaxRange()',
    "2026-12-31 17:56:39,463 INFO : [MULE CASTS] Bob's Mule (account 1, form 217, MeleeCaster, level 10): 2 physical attacks",
    '2026-12-31 17:57:00,000 ERROR: World watchdog poll failed for a Mule',
    '2026-12-31 17:57:01,000 ERROR: something else broke',
  ].join('\n');

  it('quotes the fault, the second before it and the mule line after it, and skips known and unrelated lines', () => {
    const faults = muleFaults(log);
    expect(faults).toHaveLength(1);
    expect(faults[0]).toContain('Creature.GetMaxRange');
    expect(faults[0]).toContain('@create 185');
    expect(faults[0]).toContain('form 217, MeleeCaster');
    expect(muleFaults("2026-12-31 17:56:05,205 INFO : [MULE CASTS] Bob's Mule (form 217)")).toEqual([]);
  });
});
