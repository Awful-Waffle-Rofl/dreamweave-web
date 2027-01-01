/** Release check: the pure part of the Fighting Mule helper (tools/playtest/release/mule.ts). No browser, no server. */
import { describe, expect, it } from 'vitest';
import { afterRing, aimVerdict, buffOutcome, bursts, choiceWord, coordsOf, createdLines, debuffArrived, debuffOrder, enchantmentIds, leashVerdict, isVulnerability, parseEnchantments, projectileElement, propertyValue, standstill, globalPlace, groundDistance, healthValue, muleFaults, muleHits, muleName, parseHealth, parseHit, parseStat, parseStatus, tally } from '../tools/playtest/release/mule.ts';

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
    expect(healthValue(parseHealth('Health: 54 %'))).toBeNull();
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

/** Enchantment.GetInfo, as one chat message. */
const info = (name: string, id: number, start: number): string => `Spell: ${name} (${id})\nTarget: Monstrous Mite\nLayer: 1\nSpellCategory: SlashVuln\nPower: 300\nStartTime: ${start}\nDuration: 240\nCasterGuid: 80000410\nStatModType: Float\n---------`;

describe('@getenchantments text (ACE Enchantment.GetInfo)', () => {
  const text = `${info("Swordsman's Gift", 2164, -5)} ${info('Incantation of Fire Vulnerability Other', 4481, 0)} ${info('Gossamer Flesh', 2074, -10)}`;

  it('reads each entry with its id and start time', () => {
    expect(enchantmentIds(text)).toEqual([2164, 4481, 2074]);
    expect(parseEnchantments(text)[0]).toEqual({ name: "Swordsman's Gift", id: 2164, startTime: -5 });
    expect(enchantmentIds('nothing here')).toEqual([]);
  });

  it('counts a Vulnerability, and neither Imperil nor a Yield', () => {
    expect(parseEnchantments(text).filter(isVulnerability).map((e) => e.id)).toEqual([2164, 4481]);
    expect(parseEnchantments(info('Magic Yield Other VI', 1, 0)).filter(isVulnerability)).toEqual([]);
  });
});

describe('M-5 order: was the Vulnerability on before the first hit', () => {
  const vuln = (startTime: number) => [{ name: "Swordsman's Gift", id: 2164, startTime }];
  const reading = (sentT: number, startTime: number | null) => ({ sentT, gotT: sentT + 300, enchantments: startTime === null ? [] : vuln(startTime) });

  it('does not call it proven when the debuff is first read after a hit with a start time that fits either order', () => {
    // The hit at 10 s, the debuff first read 2 s later: it may have landed after the damage.
    expect(debuffOrder(10_000, [reading(12_000, 0)]).order).toBe('unknown');
    expect(debuffOrder(10_000, [reading(12_000, -5)]).order).toBe('unknown');
  });

  it('is before when an answer showing it came ahead of the hit, or its start time puts the cast ahead of it', () => {
    expect(debuffOrder(10_000, [reading(8_000, 0)]).order).toBe('before');
    expect(debuffOrder(10_000, [reading(12_000, -15)]).order).toBe('before');
  });

  it('is after when a reading asked after the hit shows none, or the start time cannot reach back to the hit', () => {
    expect(debuffOrder(10_000, [reading(8_000, null), reading(11_000, null), reading(13_000, 0)]).order).toBe('after');
    expect(debuffOrder(10_000, [reading(16_000, 0)]).order).toBe('after');
  });

  it('is unknown when none was ever read, whatever the readings say', () => {
    expect(debuffOrder(10_000, [reading(11_000, null), reading(13_000, null)]).order).toBe('unknown');
  });
});

describe('M-5 stretches without a hit line', () => {
  it('counts the end of the window when the mule stops', () => {
    const hits = [2000, 4000, 6000, 8000, 10_000, 12_000, 14_000, 16_000];
    expect(standstill(0, hits, 26_000)).toEqual({ first: 2000, between: 2000, last: 10_000, longest: 10_000 });
  });

  it('counts the start, and the whole window when there is no hit', () => {
    expect(standstill(0, [9000, 10_000], 11_000).longest).toBe(9000);
    expect(standstill(1000, [], 8000).longest).toBe(7000);
  });
});

describe('M-8 hits after the ring', () => {
  const hits = [{ t: 2000 }, { t: 3000 }];

  it('gives none when every hit came before the ring landed', () => {
    expect(afterRing(hits, [3900, 4000], 9000)).toEqual({ ringT: 4000, after: [] });
  });

  it('gives those between the ring and the end of the hold', () => {
    expect(afterRing([...hits, { t: 5000 }, { t: 9500 }], [4000], 9000).after).toEqual([{ t: 5000 }]);
    expect(afterRing(hits, [], 9000)).toEqual({ ringT: null, after: [] });
  });
});

describe('I-5 buffs after the dispel', () => {
  const named = ['Surging Strength', 'Towering Defense'];
  const seconds = (n: string): number => (n === 'Surging Strength' ? 3 : 13);

  it('is a skip, not a pass, when a buff ran out before it could be read', () => {
    expect(buffOutcome(named, ['Towering Defense'], seconds, 5)).toEqual({ verdict: 'skip', lost: [], ranOut: ['Surging Strength'] });
  });

  it('is a skip within a heartbeat of the countdown, where the server may already have ended it', () => {
    expect(buffOutcome(['Towering Defense'], [], () => 8, 6).verdict).toBe('skip');
  });

  it('fails on a buff that went with time to spare, and passes when all are there', () => {
    expect(buffOutcome(named, [], seconds, 5)).toMatchObject({ verdict: 'fail', lost: ['Towering Defense'] });
    expect(buffOutcome(named, named, seconds, 5).verdict).toBe('pass');
  });
});

describe('role, element and projectile names', () => {
  it('turns the saved choice back into its command word', () => {
    expect(choiceWord('Your X mule can be: mage. Now: automatic (melee hybrid). Set one with /mule role', 'role')).toBe('auto');
    expect(choiceWord('Now: melee hybrid.', 'role')).toBe('hybrid');
    expect(choiceWord('Now: fire.', 'element')).toBe('fire');
    expect(choiceWord('Your X mule can only be a missile fighter.', 'role')).toBe('auto');
  });

  it('names the element of a war projectile and of nothing else', () => {
    expect([projectileElement('Flame Bolt'), projectileElement('Frost Bolt'), projectileElement('Whirling Blade'), projectileElement('Drudge Dagger')]).toEqual(['fire', 'cold', 'slashing', null]);
  });
});

describe('@getproperty answers', () => {
  it('reads a set value, an unset one whose line ends at the =, and no answer', () => {
    const line = (v: string): string => `(system) +Realmadmin (50000001): PropertyBool.Invincible =${v}`;
    expect(propertyValue([line(' True')], 0x50000001, 'PropertyBool.Invincible')).toBe('True');
    expect(propertyValue([line('')], 0x50000001, 'PropertyBool.Invincible')).toBe('');
    expect(propertyValue([line(' True')], 0x50000002, 'PropertyBool.Invincible')).toBeNull();
    expect(propertyValue(['You have no mule summoned.'], 0x50000001, 'PropertyBool.Invincible')).toBeNull();
  });
});

describe('M-5 activity: the debuff arriving ends a stretch', () => {
  it('splits the start of a mule that casts its Vulnerability before it can hit', () => {
    const readings = [{ sentT: 2000, gotT: 2200, enchantments: [] }, { sentT: 3000, gotT: 3200, enchantments: [{ name: "Swordsman's Gift", id: 2164, startTime: 0 }] }];
    expect(debuffArrived(readings)).toBe(3200);
    expect(standstill(900, [7400, 9900], 10_000).longest).toBe(6500);
    expect(standstill(900, [debuffArrived(readings)!, 7400, 9900], 10_000).longest).toBe(4200);
    expect(debuffArrived(readings.slice(0, 1))).toBeNull();
  });
});

describe('M-7 the 46 m, walked in stops', () => {
  const walk = (...reach: number[]) => reach.map((r) => ({ reach: r, jumped: false }));
  const then = (reach: number) => ({ reach, jumped: true });

  it('passes a jump at the first stop past the leash', () => {
    expect(leashVerdict([...walk(40, 42, 44, 46), then(48)]).verdict).toBe('pass');
  });

  it('fails a jump inside the leash, and a mule that never comes', () => {
    expect(leashVerdict([...walk(38), then(40)]).verdict).toBe('fail');
    expect(leashVerdict(walk(40, 44, 48, 52)).verdict).toBe('fail');
    expect(leashVerdict([...walk(46, 50.5), then(52)]).verdict).toBe('fail');
  });

  it('does not pass a jump when the mule was not seen to hold at 44 m', () => {
    expect(leashVerdict([...walk(40), then(48)]).verdict).toBe('skip');
    expect(leashVerdict([...walk(40, 44), then(48)]).verdict).toBe('pass');
  });

  it('counts the farthest stop the mule held at, when the walk stepped back before the jump', () => {
    // The stops of live job 20270101054305-f6af08, which the last-stop rule left unjudged.
    const live = [...walk(39.4, 41.2, 41.2, 43.6, 43.6, 45.9, 43.6), then(48.2)];
    expect(leashVerdict(live)).toEqual({ verdict: 'pass', why: 'held at 45.9 m, jumped by the stop at 48.2 m' });
  });

  it('does not judge a jump at the edge or a walk that stopped short', () => {
    expect(leashVerdict([...walk(42), then(45)]).verdict).toBe('skip');
    expect(leashVerdict(walk(40, 44)).verdict).toBe('skip');
  });
});

describe('M-8 one aim', () => {
  it('fails on a hit on the other monster, even when the ring reached only one', () => {
    expect(aimVerdict('Alpha', ['Alpha', 'Bravo'], 1, 0)).toBe('fail');
    expect(aimVerdict('Alpha', ['Bravo'], 2, 3)).toBe('fail');
  });

  it('leaves a clean attempt unjudged when the ring or the hits after it are short, and passes otherwise', () => {
    expect(aimVerdict('Alpha', ['Alpha', 'Alpha'], 1, 2)).toBe('skip');
    expect(aimVerdict('Alpha', ['Alpha', 'Alpha'], 2, 1)).toBe('skip');
    expect(aimVerdict('Alpha', ['Alpha', 'Alpha'], 2, 2)).toBe('pass');
  });
});
