/** Release check, World Event and Avatar helpers (tools/playtest/release/event.ts, avatar.ts): the pure parts and the settings undo. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clockIn, openShop } from '../tools/playtest/release/avatar.ts';
import { judgeControl } from '../tools/playtest/release/cases/w7.ts';
import { spotAt } from '../tools/playtest/release/cases/w9.ts';
import { CASES } from '../tools/playtest/release/cases/index.ts';
import {
  championHealthFromLog, effigyCount, eliteEvidence, healthFromAppraisal, Listener, long, nextInTurn, ownHit, paidACrate, parseEventLine, parseFetched,
  remainsOf, requireRoom, sameChampion, setSettings, shelterOpen, startCommand, startEvent, threeGolemKinds, tymLogEvidence,
} from '../tools/playtest/release/event.ts';
import type { CaseClients, CaseContext, ReleaseClient } from '../tools/playtest/release/lib.ts';

describe("the Avatar's shop", () => {
  const ctx = { sleep: async () => undefined } as unknown as CaseContext;
  const monarch = (avatars: ReadonlyArray<{ guid: number; dist: number; answer: { ok: boolean; message: string } }>, used: number[]): ReleaseClient => ({
    name: 'M',
    send: async () => ['Your Avatar answers.'],
    waitFor: async (probe: () => Promise<unknown>) => probe(),
    evaluate: async (js: string) => {
      const at = /vendorAt\((\d+)\)/.exec(js);
      if (!at) return avatars.map((a) => ({ guid: a.guid, name: 'Allegiance Avatar', kind: 'vendor', dist: a.dist }));
      used.push(Number(at[1]));
      return avatars.find((a) => a.guid === Number(at[1]))!.answer;
    },
  }) as unknown as ReleaseClient;
  const other = { guid: 1, dist: 1, answer: { ok: false, message: 'This Avatar serves another allegiance.' } };

  it('passes over the nearer Avatar of another allegiance', async () => {
    const used: number[] = [];
    await expect(openShop(ctx, monarch([other, { guid: 2, dist: 3, answer: { ok: true, message: 'shop' } }], used))).resolves.toBe('shop');
    expect(used).toEqual([1, 2]);
  });
  it('is blocked when only the other Avatar is there, and when its own shop stays shut', async () => {
    await expect(openShop(ctx, monarch([other], []))).rejects.toThrow(/1 Avatar\(s\) of another allegiance/);
    const used: number[] = [];
    await expect(openShop(ctx, monarch([{ guid: 2, dist: 1, answer: { ok: false, message: 'too far' } }, { guid: 3, dist: 2, answer: { ok: true, message: 'shop' } }], used))).rejects.toThrow(/did not open: too far/);
    expect(used).toEqual([2]);
  });
});

describe("the free return to a Thread", () => {
  const opened = '2026-12-31 22:11:56,652 INFO : [WORLDEVENT] run=4 shelter open audience=everyone close<=07:54:40Z\n';
  const over = '2026-12-31 22:14:03,098 INFO : [WORLDEVENT] run=4 shelter: event over, closes 06:29:03Z\n';
  const at = (utc: string): number => Date.parse(`2027-01-01T${utc}Z`);

  it('the shelter is read from the last shelter line of the log', () => {
    expect(shelterOpen('nothing of the kind', at('06:15:00'))).toBe(false);
    expect(shelterOpen(opened, at('06:12:30'))).toBe(true);
    expect(shelterOpen(opened + over, at('06:15:00'))).toBe(true);
    expect(shelterOpen(opened + over, at('06:30:00'))).toBe(false);
    expect(shelterOpen(over.replace('06:29:03', '00:05:00'), Date.parse('2026-12-31T23:55:00Z'))).toBe(true); // over midnight
    expect(shelterOpen(over + opened, at('06:40:00'))).toBe(true);
  });
  it('a free return is blocked only while an earlier shelter is open, else it is a fault', () => {
    const free = 'You step back into the Thread. You left it for the World Event, so this return costs you nothing.';
    expect(judgeControl(free, 0, true)).toBe('blocked');
    expect(judgeControl(free, 0, false)).toBe('fail');
    expect(judgeControl("You step back into Gaerlan's Acid Ring. Entries left: 2.", 1, false)).toBe('pass');
    expect(judgeControl("You step back into Gaerlan's Acid Ring. Entries left: 3.", 0, true)).toBe('fail');
  });
});

describe('what counts as a pass', () => {
  it('a claim that brought only the keys of the participation payout paid no crate', () => {
    expect(paidACrate(['Durable Legendary Key', 'Durable Legendary Key'])).toBe(false);
    expect(paidACrate(['Durable Legendary Key', 'Salvage Crate'])).toBe(true);
    expect(paidACrate([])).toBe(false);
  });
  it('a champion announced while the one before it was alive came out of turn', () => {
    // The death was seen 20 s after the next line: the sign is kept, not clamped to 0.
    expect(nextInTurn(100_000, 120_000)).toBe(false);
    expect(nextInTurn(118_000, 120_000)).toBe(true);
    expect(nextInTurn(125_000, 120_000)).toBe(true);
    expect(nextInTurn(131_000, 120_000)).toBe(false);
  });
  it('a champion that leaves a treasure pile left its remains', () => {
    expect(remainsOf("Treasure of The Pale Idol of Bak't", "The Pale Idol of Bak't")).toBe(true);
    expect(remainsOf('Corpse of Ghurrak Bonehide', 'Ghurrak Bonehide')).toBe(true);
    expect(remainsOf('Corpse of Drudge Stalker', 'Ghurrak Bonehide')).toBe(false);
    expect(remainsOf("The Pale Idol of Bak't", "The Pale Idol of Bak't")).toBe(false);
  });
  it('the elite spawn line does not make three kinds out of one', () => {
    expect(threeGolemKinds(new Set(['Giant Pancake Golem']), 1)).toBe(false);
    expect(threeGolemKinds(new Set(['Pancake Golem']), 1)).toBe(false);
    expect(threeGolemKinds(new Set(['Pancake Golem', 'Giant Pancake Golem']), 1)).toBe(false);
    expect(threeGolemKinds(new Set(['Pancake Golem', 'Silver Dollar Pancake Golem']), 1)).toBe(true);
    expect(threeGolemKinds(new Set(['Pancake Golem', 'Silver Dollar Pancake Golem']), 0)).toBe(false);
  });
  it("only the character's own damage on the boss is its hit", () => {
    const boss = 'Vhaleth, Matron of the Black Clutch';
    expect(ownHit(`(combat) You nick ${boss} for 7 points of piercing damage! `, 'Vhaleth')).toBe(true);
    expect(ownHit(`(combat) Critical hit!  You gore ${boss} for 70 points of piercing damage!`, 'Vhaleth')).toBe(true);
    expect(ownHit(`(combat) ${boss} slashes you for 5 points.`, 'Vhaleth')).toBe(false);
    expect(ownHit('(combat) You nick Drudge Stalker for 7 points of piercing damage!', 'Vhaleth')).toBe(false);
    expect(ownHit(`(combat) ${boss} evaded your attack, You lost 3 points.`, 'Vhaleth')).toBe(false);
  });
  it('the server log: a [TYM] warning counts, and the Defense line gives its contestants', () => {
    const running = '2026-12-31 17:22:02,477 INFO : [TYM] contest 3 Defense running with 4 contestant(s): 0x50000001';
    expect(tymLogEvidence(running)).toEqual({ bad: [], defense: { line: '[TYM] contest 3 Defense running with 4 contestant(s): 0x50000001', contestants: 4 } });
    const warn = '2026-12-31 17:22:03,000 WARN : [TYM] contest 3 could not be set up';
    expect(tymLogEvidence(`${running}\n${warn}`).bad).toEqual([warn]);
    expect(tymLogEvidence('2026-12-31 17:22:02,477 INFO : [TYM] tuning loaded').defense).toBeNull();
  });
});

describe('the guards', () => {
  afterEach(() => vi.unstubAllEnvs());
  const ctx = { require: (cond: unknown, reason: string) => { if (!cond) throw new Error(reason); } } as unknown as CaseContext;
  it('nothing server-wide happens off a private server', async () => {
    vi.stubEnv('AC_REALM_CONTROL', '');
    await expect(setSettings(ctx, [long('a', 1)])).rejects.toThrow(/private server only/);
    await expect(startEvent(ctx, 'random')).rejects.toThrow(/private server only/);
  });
  it('a full pack is named', async () => {
    const full = { name: 'Admin', evaluate: async () => 0 } as unknown as ReleaseClient;
    await expect(requireRoom(ctx, full)).rejects.toThrow(/pack is full/);
    await expect(requireRoom(ctx, { name: 'A', evaluate: async () => 12 } as unknown as ReleaseClient)).resolves.toBeUndefined();
  });
});

describe('championHealthFromLog', () => {
  const fallen = (k: number): string => `[WORLDEVENT] run=2 champion fallen boss=b${k} index=${k}/3 spawnedAt=1s killedAt=2s maxHealth=247500 sizedPower=0.00`;
  it('reads the early champions from their fall and the final one from its health line', () => {
    const log = [fallen(1), fallen(2), "[WORLDEVENT] run=2 boss 'vhaleth' base health rebased to 750000 (max=750000)"].join('\n');
    expect(championHealthFromLog(log, 3, 'vhaleth')).toEqual([247500, 247500, 750000]);
    expect(championHealthFromLog(log.replace(fallen(2), ''), 3, 'vhaleth')).toBeNull();
    expect(championHealthFromLog(fallen(1), 3, 'vhaleth')).toBeNull();
    // A champion missing from the last rush is not filled in from an earlier run's.
    const later = [fallen(1).replace('run=2', 'run=7'), "[WORLDEVENT] run=7 boss 'vhaleth' base health rebased to 750000 (max=750000)"].join('\n');
    expect(championHealthFromLog(`${log}\n${later}`, 3, 'vhaleth')).toBeNull();
  });
});

describe('eliteEvidence', () => {
  const head = '[WORLDEVENT] run=4 state Announced -> Active reason=x';
  const wave = (w: number, n: number): string => `[WORLDEVENT] run=4 wave=${w} band=42-53 spawned=${n} alive=9`;
  const elite = '[WORLDEVENT] run=4 spawn wcid=1009368 guid=0x1 loc=0x1';
  it('counts only a third wave that spawned, and the spawns of the elite in that run', () => {
    const log = [head, wave(0, 5), wave(1, 5), wave(2, 5), elite].join('\n');
    expect(eliteEvidence(log, 1009368)).toEqual({ run: '4', eliteWaves: [wave(2, 5)], spawns: [elite] });
    expect(eliteEvidence([head, wave(0, 5), wave(2, 0), '[WORLDEVENT] run=4 uplift wcid=1009368 to level 42'].join('\n'), 1009368)).toEqual({ run: '4', eliteWaves: [], spawns: [] });
    expect(eliteEvidence([log, head.replace('run=4', 'run=5')].join('\n'), 1009368)).toEqual({ run: '5', eliteWaves: [], spawns: [] });
    expect(eliteEvidence('', 1009368)).toBeNull();
  });
});

describe('parseEventLine', () => {
  it('reads the champion sequence, with the chat kind in front', () => {
    expect(parseEventLine('(channel) [World Event] Champion 1 of 6: The Red Reaping has come.')).toEqual({ kind: 'champion', number: 1, count: 6, name: 'The Red Reaping' });
    expect(parseEventLine('[World Event] The final champion, Vhaleth, Matron of the Black Clutch, has arrived at the field!'))
      .toEqual({ kind: 'final', name: 'Vhaleth, Matron of the Black Clutch', anchor: 'the field' });
    expect(parseEventLine('[World Event] Vhaleth, Matron of the Black Clutch has arrived at Holtburg!')).toMatchObject({ kind: 'arrived', name: 'Vhaleth, Matron of the Black Clutch' });
    expect(parseEventLine('[World Event] Aurex has fallen. The final champion comes now.')).toEqual({ kind: 'fallen', name: 'Aurex', next: 'final', when: 'now' });
    expect(parseEventLine('[World Event] Vhaleth, Matron of the Black Clutch has been slain at Holtburg! Most kills: A (3). 2 defenders took part.'))
      .toEqual({ kind: 'slain', name: 'Vhaleth, Matron of the Black Clutch', anchor: 'Holtburg' });
    expect(parseEventLine('[World Event] The event at Holtburg was cancelled.')).toEqual({ kind: 'cancelled', anchor: 'Holtburg' });
    expect(parseEventLine('[World Event] Kill Count at Holtburg failed - time ran out. A consolation cache remains.')).toEqual({ kind: 'failed', reason: 'time ran out' });
  });

  it('reads the daily reward lines, the warning apart from the refusal', () => {
    expect(parseEventLine('(system) Allegiance event rewards today: 1 of 1.')).toEqual({ kind: 'rewardCount', used: 1, limit: 1 });
    expect(parseEventLine('[World Event] You have already taken 1 allegiance event reward today, so this event will not give you one. You can take another in 3h 5m.'))
      .toEqual({ kind: 'rewardTaken', household: false, limit: 1, headsUp: true, until: '3h 5m' });
    expect(parseEventLine('Your household has already taken 3 allegiance event rewards today. You can take another in 40m.'))
      .toEqual({ kind: 'rewardTaken', household: true, limit: 3, headsUp: false, until: '40m' });
  });

  it('ignores ordinary chat', () => {
    expect(parseEventLine('(say) Bob says, "Champion 1 of 6: me has come."')).toBeNull();
    expect(parseEventLine('[World Event] 30 seconds remain!')).toBeNull();
  });
});

describe('small readers', () => {
  it('matches a champion with or without "The" and its title, never another one', () => {
    expect(sameChampion('Red Reaping', 'The Red Reaping')).toBe(true);
    expect(sameChampion('Vhaleth, Matron of the Black Clutch', 'Vhaleth')).toBe(true);
    expect(sameChampion('The Black Draught', 'The Red Reaping')).toBe(false);
  });
  it('reads health and the effigy count', () => {
    expect(healthFromAppraisal('Vhaleth\nHealth: 750,000/750,000')).toEqual({ cur: 750000, max: 750000 });
    expect(healthFromAppraisal('no vitals')).toBeNull();
    expect(effigyCount('Attuned to Vhaleth. 1 of 50 slain.')).toEqual({ have: 1, of: 50 });
    expect(effigyCount('Use the effigy on a living creature')).toBeNull();
  });
  it('takes a fetched value after the last ": ", so a time of day and a colon in the description survive', () => {
    expect(parseFetched(['(system) world_events_schedule - (non-retail function) slots, each HH:mm in the zone below: see it: 17:30'], 'world_events_schedule')).toBe('17:30');
    expect(parseFetched(['(system) allegiance_avatar_event_min_level - Minimum level: 40'], 'allegiance_avatar_event_min_level')).toBe('40');
    expect(parseFetched(['(system) something_else - x: 1'], 'allegiance_avatar_event_min_level')).toBeNull();
  });
  it('writes the start command, the clock in a zone and a summit position', () => {
    expect(startCommand({ source: 'sky_rift', family: 'drudge', goal: 'kill_boss', boss: 'vhaleth' })).toBe('@worldevent start --source sky_rift --family drudge --goal kill_boss --boss vhaleth --here');
    expect(startCommand({ source: 's', family: 'f', goal: 'kill_boss', minDuration: 30 })).toBe('@worldevent start --source s --family f --goal kill_boss --min-duration 30 --here');
    expect(startCommand('random')).toBe('@worldevent start random --here');
    expect(clockIn('America/Los_Angeles', Date.UTC(2026, 11, 31, 1, 5))).toBe('17:05');
    // 10 m due east of global (192 + 100, 2 * 192 + 30): landblock 0x0102, outdoor cell 4 * 8 + 1 + 1.
    expect(spotAt({ x: 292, y: 414, z: 5 }, 10, 90, 3)).toEqual({ cell: 0x01020022, x: 110, y: 30, z: 8 });
  });
});

/** A staff client that keeps the server's settings in a map and answers as the server does. */
function fakeServer(values: Map<string, string>, refuse: string[] = []) {
  const sent: string[] = [];
  const staff = {
    send: async (text: string): Promise<string[]> => {
      sent.push(text);
      const [cmd, key, value] = text.split(' ') as [string, string, string?];
      if (cmd.startsWith('@modify') && !refuse.includes(key)) values.set(key, value!);
      return values.has(key) ? [`(system) ${key} - a setting: ${values.get(key)}`] : [];
    },
  } as unknown as ReleaseClient;
  const restores: Array<(c: CaseClients) => Promise<unknown>> = [];
  const ctx = { staff, require: () => {}, restore: (_l: string, fn: (c: CaseClients) => Promise<unknown>) => { restores.push(fn); }, log: () => {} } as unknown as CaseContext;
  const putBack = async (): Promise<void> => { for (const fn of [...restores].reverse()) await fn({ staff } as CaseClients); };
  return { ctx, sent, restores, putBack };
}

describe('setSettings', () => {
  beforeEach(() => vi.stubEnv('AC_REALM_CONTROL', 'test'));
  afterEach(() => vi.unstubAllEnvs());
  it('saves, sets and puts back', async () => {
    const values = new Map([['a', '2'], ['b', '40']]);
    const s = fakeServer(values);
    expect(await setSettings(s.ctx, [long('a', 1), long('b', 0)])).toEqual({ a: '2', b: '40' });
    expect([...values]).toEqual([['a', '1'], ['b', '0']]);
    await s.putBack();
    expect([...values]).toEqual([['a', '2'], ['b', '40']]);
  });
  it('blocks on a change that did not take, with the undo of the ones before it already registered', async () => {
    const values = new Map([['a', '2'], ['b', '40']]);
    const s = fakeServer(values, ['b']);
    await expect(setSettings(s.ctx, [long('a', 1), long('b', 0)])).rejects.toThrow(/did not take/);
    expect(s.restores).toHaveLength(2);
    await s.putBack();
    expect(values.get('a')).toBe('2');
  });
  it('blocks on an unknown setting without writing it', async () => {
    const s = fakeServer(new Map());
    await expect(setSettings(s.ctx, [long('nope', 1)])).rejects.toThrow(/gave no value/);
    expect(s.sent.filter((t) => t.startsWith('@modify'))).toEqual([]);
  });
});

describe('Listener', () => {
  it('keeps every line with its time and reads each only once', async () => {
    let at = 100;
    const feed: Array<Array<[number, string, string]>> = [[[6, 'chat', '(system) [World Event] Champion 1 of 6: Aurex has come.'], [7, 'target-died', '']], []];
    const marks: string[] = [];
    const client = { name: 'P', mark: async () => 5, evaluate: async (js: string) => { marks.push(js); return feed.shift() ?? []; } } as unknown as ReleaseClient;
    const l = await Listener.start([client], () => at);
    await l.poll();
    at = 200;
    await l.poll();
    expect(marks[0]).toContain('events(5)');
    expect(marks[1]).toContain('events(7)');
    expect(l.lines).toHaveLength(1);
    expect(l.event('champion')).toMatchObject({ number: 1, name: 'Aurex', line: { at: 100, who: 'P' } });
    expect(l.event('final')).toBeUndefined();
  });
});

describe('the event cases', () => {
  it('are registered, each with a plain character', () => {
    for (const id of ['W-1', 'W-2', 'W-3', 'W-4', 'W-5', 'W-8', 'W-9', 'W-10']) {
      const c = CASES.find((x) => x.id === id);
      expect(c?.needs.clients?.[0], id).toBe('staff');
      expect(c?.needs.clients, id).toContain('plain');
    }
  });
});
