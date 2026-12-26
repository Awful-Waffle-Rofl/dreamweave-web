/**
 * The loot assist (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md, "Looting"), in the engine: which
 * corpses of the character's own kills are looted, when, and what happens when a loot goes wrong. The real routine
 * engine and agent API over a fake host, on the injected clock. The container side of AgentApi.loot is in
 * verify-dreamweave-loot-container.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ALL_MODULES_OFF, emptyVtankData, type LootRule, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';
import { lootAssistSettings, type LootReach } from '../packages/renderer/src/agent/macro/assist.ts';
import { inLootReach, lootLookM } from '../packages/renderer/src/agent/macro/lootReach.ts';
import { LootExtras } from '../packages/renderer/src/agent/macro/lootExtras.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';
import { openDat } from './_harness/dat.js';

const KEEP: LootRule = { label: 'all', action: 'keep', match: {} };
const CORPSE = 'Corpse of Drudge Skulker';
const ARM: LootReach = { kind: 'range', meters: 9.144 };
const PORTAL = resolve(__dirname, '../dat/client_portal.dat');

type Item = { guid: number; name: string; itemType?: number; uiEffects?: number };
type Kill = { name: string; at: number };

describe('inLootReach', () => {
  const me = { x: 0, y: 0 };
  const noWalk = (): never => { throw new Error('no walk is asked for'); };
  const north = (dist: number) => ({ dist, bearing: 0 });

  it('range: the straight distance, 9.1 m in and 9.2 m out', () => {
    expect(inLootReach(ARM, me, north(9.1), noWalk)).toBe(true);
    expect(inLootReach(ARM, me, north(9.2), noWalk)).toBe(false);
  });

  it('area: within 40 m of the anchor, wherever the character is', () => {
    const area: LootReach = { kind: 'area', x: 0, y: 0, meters: 40 };
    // The character 60 m north of the anchor, the corpse due south of the character.
    const from = { x: 0, y: 60 };
    expect(inLootReach(area, from, { dist: 100, bearing: 180 }, noWalk)).toBe(true);
    expect(inLootReach(area, from, { dist: 100.1, bearing: 180 }, noWalk)).toBe(false);
    expect(inLootReach(area, from, { dist: 60, bearing: 0 }, noWalk)).toBe(false);
  });

  it('walk: the length of the way, no drop and no leap', () => {
    const walk: LootReach = { kind: 'walk', meters: 25 };
    const way = (len: number, drops = 0, leaps = 0) => () => ({ len, drops, leaps });
    expect(inLootReach(walk, me, north(10), way(24.9))).toBe(true);
    expect(inLootReach(walk, me, north(10), way(25.1))).toBe(false);
    expect(inLootReach(walk, me, north(10), way(10, 1))).toBe(false);
    expect(inLootReach(walk, me, north(10), way(10, 0, 1))).toBe(false);
    expect(inLootReach(walk, me, north(10), () => 'none')).toBe(false);
    // Not known (one room, or the landscape): the straight distance decides.
    expect(inLootReach(walk, me, north(24), () => null)).toBe(true);
    expect(inLootReach(walk, me, north(25.1), () => null)).toBe(false);
  });

  it('how far to look: twice the radius of an area, the reach itself otherwise', () => {
    expect(lootLookM({ kind: 'area', x: 0, y: 0, meters: 40 })).toBe(80);
    expect(lootLookM(ARM)).toBe(9.144);
    expect(lootLookM({ kind: 'walk', meters: 25 })).toBe(25);
  });
});

describe('the loot assist in the engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  /** What lies on each corpse (guid → items). */
  let contents: Map<number, Item[]>;
  /** Each pick sent: the item and when. */
  let picks: Array<{ guid: number; at: number }>;
  /** Each Use of a corpse: when. */
  let uses: Array<{ guid: number; at: number }>;
  /** A test's say on a pick: true when it dealt with it itself (the item stays where it is). */
  let onPick: ((g: number) => boolean) | null;

  const tick = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    contents = new Map();
    picks = [];
    uses = [];
    onPick = null;
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      if (!contents.has(g)) return true;
      uses.push({ guid: g, at: host.t });
      host.container = host.container?.guid === g ? null : { guid: g, items: [...contents.get(g)!] };
      return true;
    };
    host.pickUp = (g: number) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      picks.push({ guid: g, at: host.t });
      if (!onPick?.(g)) arrive(g);
      return true;
    };
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  /** The item moves off its corpse into the pack. */
  const arrive = (g: number) => {
    for (const [corpse, items] of contents) {
      const it = items.find((i) => i.guid === g);
      if (!it) continue;
      contents.set(corpse, items.filter((i) => i !== it));
      host.inv.push({ guid: g, name: it.name, where: 'main pack', itemType: it.itemType, uiEffects: it.uiEffects } as AgentItem);
      if (host.container?.guid === corpse) host.container.items = [...contents.get(corpse)!];
    }
  };

  const corpse = (guid: number, items: Item[] = [{ guid: guid + 1, name: 'Pyreals' }], x = 80, y = 23, killer = 'Claude Test') => {
    host.add({ guid, name: CORPSE, objectDescFlags: 0x2000, x, y });
    host.appraisals.set(guid, `${CORPSE}\nKilled by ${killer}.`);
    contents.set(guid, items);
  };
  const profile = (settings: Record<string, string | number | boolean> = {}, over: Partial<RoutineProfile> = {}): RoutineProfile => ({
    name: 'Auto', modules: { ...ALL_MODULES_OFF, combat: true, looting: true, inventory: true },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [KEEP], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { AttackDistance: 20, EnableBuffing: false, ...lootAssistSettings(true), ...settings },
    vtank: emptyVtankData(), ...over,
  });
  const start = (p: RoutineProfile = profile(), reach: LootReach | null = ARM) => { api.routine.lootReach = reach; api.routine.start(p); };
  const kills = () => (api.routine as unknown as { kills: Kill[] }).kills;
  /** A kill of the run's, `ago` ms old. */
  const kill = (ago = 0) => { kills().push({ name: 'Drudge Skulker', at: host.t - ago }); };
  const picked = (g: number) => picks.filter((p) => p.guid === g).length;
  const used = (g: number) => uses.filter((u) => u.guid === g).length;
  const monster = (guid: number, x: number, y: number) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x, y });

  const C = 0x80006000;

  it('an owed corpse within reach is opened, emptied by the rules and closed', async () => {
    corpse(C);
    start();
    kill();
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
    expect(host.container).toBeNull();
    expect(api.routine.lootAssist()).toEqual({ taken: 1, freeSlots: 50, stopped: null });
  });

  /** The engine's own look at the corpses. */
  const look = () => (api.routine as unknown as { assessLoot(): { ready: unknown[]; awaited: boolean } }).assessLoot();

  it('a kill whose corpse has not appeared is waited for by the clock, then let go at 5 s', async () => {
    start();
    kill();
    await tick(4000);
    expect(look().awaited).toBe(true);
    await tick(2000);
    expect(look().awaited).toBe(false);
  });

  const patrol = (): Partial<RoutineProfile> => {
    const o = toGlobal(HOLTBURG, 80, 20);
    const at = (dy: number) => mapCoordsText({ x: o.x, y: o.y + dy });
    return {
      modules: { ...ALL_MODULES_OFF, combat: true, looting: true, inventory: true, navigation: true },
      routes: [{ name: 'Loop', mode: 'circular', points: [at(30), at(0)] }], navRoute: 'Loop',
    };
  };

  it('a corpse out of reach is let go in the same step: no wait, the patrol leg starts', async () => {
    corpse(C, undefined, 80, 5); // 15 m behind: past the 9.144 m reach
    start(profile({ EnableNav: true }, patrol()));
    kill();
    await tick(1000);
    expect(host.me.y).toBeGreaterThan(20.5); // walking the leg
    expect(used(C)).toBe(0);
  });

  it('a kill not yet shown by its corpse holds the patrol; let go at 5 s, the leg starts', async () => {
    start(profile({ EnableNav: true }, patrol()));
    kill();
    await tick(4000);
    expect(host.me.y).toBe(20);
    await tick(3000);
    expect(host.me.y).toBeGreaterThan(20.5);
  });

  it('a corpse let go as out of reach is still looted when it comes within reach later, known by its description', async () => {
    corpse(C, undefined, 80, 40);
    start();
    kill();
    await tick(1500);
    host.me.y = 37;
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
  });

  it('a kill 299 s old has its far corpse examined, 301 s old does not', async () => {
    host.t = 400_000;
    const asked = vi.spyOn(api, 'appraise');
    corpse(C, undefined, 80, 40); // 20 m: out of reach
    start();
    kill(301_000);
    await tick(3000);
    expect(asked.mock.calls.some((c) => c[0] === C)).toBe(false);
    kill(299_000);
    await tick(600);
    expect(asked.mock.calls.some((c) => c[0] === C)).toBe(true);
  });

  it('monsters in range: the corpse waits; after 8 s with none within 4.6 m it is looted', async () => {
    corpse(C);
    monster(0x80006100, 80, 32); // 12 m
    start();
    kill();
    await tick(7500);
    expect(used(C)).toBe(0);
    await tick(3500);
    expect(picked(C + 1)).toBe(1);
  });

  it('monsters in range with one 4 m off: the corpse goes on waiting', async () => {
    corpse(C);
    monster(0x80006100, 80, 24);
    start();
    kill();
    await tick(30_000);
    expect(used(C)).toBe(0);
  });

  it('monsters in range with one attacking from 20 m: the corpse goes on waiting', async () => {
    corpse(C);
    monster(0x80006100, 80, 39.5);
    start(profile({ AttackDistance: 25 }));
    kill();
    // A spell, so the blows are a caster's from where it stands (a melee line is only laid on a monster beside you).
    for (let i = 0; i < 30; i++) { api.pushChat('You resist the spell cast by Drudge Skulker', 0x15); await tick(1000); }
    expect(used(C)).toBe(0);
    // The casts stop: nothing is on you any more once the client's "casting at you" mark has aged out, and the corpse has long waited its 8 s.
    await tick(90_000);
    expect(picked(C + 1)).toBe(1);
  });

  /** What each decide call was told about buffing now (modules and EnableBuffing on). */
  const watchDecide = () => {
    const seen: Array<{ buffing: boolean; idle: boolean }> = [];
    const real = VtMacro.prototype.decide;
    vi.spyOn(VtMacro.prototype, 'decide').mockImplementation(function (this: VtMacro, ...a: Parameters<VtMacro['decide']>) {
      const o = a[2] as { buffing: boolean; idle: boolean };
      seen.push({ buffing: o.buffing, idle: o.idle });
      return real.apply(this, a);
    });
    return seen;
  };
  const buffing = (): Partial<RoutineProfile> => ({ modules: { ...ALL_MODULES_OFF, buffs: true, combat: true, looting: true, inventory: true } });

  it('a corpse waiting holds the idle buffs', async () => {
    const seen = watchDecide();
    start(profile({ EnableBuffing: true }, buffing()));
    kill(); // its corpse has not appeared yet
    await tick(3000);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.idle)).toBe(true);
    await tick(4000);
    expect(seen.at(-1)).toEqual({ buffing: true, idle: true });
  });

  it('a corpse blocked by the pack or burden holds neither buffs nor the patrol', async () => {
    for (const block of ['pack', 'burden'] as const) {
      api.routine.stop();
      host.me.x = 80; host.me.y = 20;
      host.freeSlots = block === 'pack' ? 2 : 50;
      host.burdenPercent = () => (block === 'burden' ? 100 : 30);
      const seen = watchDecide();
      corpse(C);
      const p = patrol();
      start(profile({ EnableBuffing: true, EnableNav: true }, { ...p, modules: { ...p.modules!, buffs: true } }));
      kill();
      await tick(600);
      expect(seen.length, block).toBeGreaterThan(0);
      expect(seen[0], block).toEqual({ buffing: true, idle: true });
      await tick(1000);
      expect(host.me.y, block).toBeGreaterThan(20.5);
      expect(used(C), block).toBe(0);
      vi.restoreAllMocks();
    }
  });

  it('2 free slots: no corpse is started, stopped is pack; 3 free: it is, without a restart', async () => {
    host.freeSlots = 2;
    corpse(C);
    start();
    kill();
    await tick(8000);
    expect(used(C)).toBe(0);
    expect(api.routine.lootAssist()).toEqual({ taken: 0, freeSlots: 2, stopped: 'pack' });
    host.freeSlots = 3;
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
  });

  it('100% burden: stopped is burden; 99%: it is looted, without a restart', async () => {
    let burden = 100;
    host.burdenPercent = () => burden;
    corpse(C);
    start();
    kill();
    await tick(8000);
    expect(used(C)).toBe(0);
    expect(api.routine.lootAssist()?.stopped).toBe('burden');
    burden = 99;
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
    expect(api.routine.lootAssist()?.stopped).toBeNull();
  });

  const three = (): Item[] => [{ guid: C + 1, name: 'Pyreals' }, { guid: C + 2, name: 'Iron Sword' }, { guid: C + 3, name: 'Gold Ring' }];

  it('the pack fills on the second of three items: the corpse is not finished; with room again the third is taken', async () => {
    host.freeSlots = 4;
    onPick = (g) => {
      if (host.freeSlots > 0) {
        arrive(g);
        host.freeSlots = g === C + 2 ? 0 : host.freeSlots - 1;
        return true;
      }
      api.pushChat('Claude Test is completely full!', 0x1a);
      return true;
    };
    corpse(C, three());
    start();
    kill();
    await tick(12_000);
    expect(picked(C + 1)).toBe(1);
    expect(picked(C + 2)).toBe(1);
    expect(host.inv.some((i) => i.guid === C + 3)).toBe(false);
    const before = picked(C + 3);
    await tick(5000);
    expect(picked(C + 3)).toBe(before); // nothing is started with the pack full
    host.freeSlots = 40;
    await tick(5000);
    expect(host.inv.some((i) => i.guid === C + 3)).toBe(true);
    expect(api.routine.lootAssist()?.taken).toBe(3);
  });

  it('a refusal for a full pack while slots show free is not retried every step', async () => {
    onPick = () => { api.pushChat('Claude Test is completely full!', 0x1a); return true; };
    corpse(C);
    start();
    kill();
    await tick(29_000);
    const early = picks.length;
    await tick(20_000);
    expect(early).toBeLessThanOrEqual(3);
    expect(picks.length).toBeGreaterThan(early); // and it is tried again later
    expect(picks.length).toBeLessThanOrEqual(6);
  });

  it('a loot broken off by an attack is resumed after the fight and takes only what is left', async () => {
    const foe = 0x80006100;
    let broke = false;
    onPick = (g) => {
      arrive(g);
      if (!broke) {
        broke = true;
        monster(foe, 80, 22);
        setTimeout(() => { api.attack(foe); }, 0);
      }
      return true;
    };
    corpse(C, three());
    start();
    kill();
    await tick(3000);
    expect(broke).toBe(true);
    expect(picks.length).toBe(1);
    expect(host.container?.guid).toBe(C); // left open by the break
    host.objs.delete(foe);
    await tick(10_000);
    expect(picked(C + 1)).toBe(1);
    expect(picked(C + 2)).toBe(1);
    expect(picked(C + 3)).toBe(1);
    expect(host.container).toBeNull(); // the loot opened it, so the loot closes it
    expect(api.routine.lootAssist()?.taken).toBe(3);
  });

  const HIT = 'The Drudge Skulker hits your chest for 6 points of bludgeoning damage!';
  /** A rules-only profile: its fight step is an attack order the host records. */
  const plainFight = (): RoutineProfile => ({ ...profile(), vtank: undefined });
  /** A monster comes up beside you and hits as the first item arrives. */
  const attackOnFirst = (foe: number) => {
    let done = false;
    onPick = (g) => {
      arrive(g);
      if (!done) { done = true; monster(foe, 80, 21); api.pushChat(HIT, 0x15); }
      return true;
    };
  };

  it('a monster attacking mid-loot breaks it off: the fight comes next, then only what is left', async () => {
    const foe = 0x80006100;
    attackOnFirst(foe);
    corpse(C, three());
    start(plainFight());
    kill();
    await tick(3000);
    expect(picks.length).toBe(1);
    expect(host.container).toBeNull();
    expect(used(C)).toBe(2);
    const fight = host.sent.findIndex((x) => x.startsWith(`attack ${foe.toString(16)} `));
    expect(fight).toBeGreaterThan(host.sent.lastIndexOf(`use ${C.toString(16)}`));
    host.pending = false;
    host.dying.add(foe);
    await tick(300);
    host.objs.delete(foe);
    await tick(10_000);
    expect(picks.map((x) => x.guid)).toEqual([C + 1, C + 2, C + 3]);
    expect(host.container).toBeNull();
  });

  it('an attacker the run cannot fight: the corpse is opened once, not over and over, until the attack ends', async () => {
    const foe = 0x80006100;
    attackOnFirst(foe);
    corpse(C, three());
    start(plainFight());
    api.routine.targetFilter = () => false;
    kill();
    for (let i = 0; i < 40; i++) { await tick(1000); api.pushChat(HIT, 0x15); }
    expect(used(C)).toBe(2); // opened, and closed
    expect(picks.length).toBe(1);
    host.objs.delete(foe);
    await tick(5000);
    expect(picks.map((x) => x.guid)).toEqual([C + 1, C + 2, C + 3]);
  });

  it('under an attack the run cannot fight, a corpse is not started and does not hold the patrol', async () => {
    const foe = 0x80006100;
    corpse(C);
    monster(foe, 80, 21);
    start({ ...profile({ EnableNav: true }, patrol()), vtank: undefined });
    api.routine.targetFilter = () => false;
    api.pushChat(HIT, 0x15);
    kill();
    await tick(1500);
    expect(used(C)).toBe(0);
    expect(host.me.y).toBeGreaterThan(20.5); // walking on
  });

  it('the walk to each corpse is planned once, until you have moved 2 m or 5 s have passed', () => {
    const planned = vi.spyOn(api, 'floorRoute');
    for (let i = 0; i < 10; i++) corpse(C + 0x10 * (i + 1), [], 76 + i, 26);
    start(profile(), { kind: 'walk', meters: 25 });
    kill();
    // Already described as yours: this test is of the walks only.
    const book = (api.routine as unknown as { loot: LootExtras }).loot.book;
    for (let i = 0; i < 10; i++) book.describe(C + 0x10 * (i + 1), 'Killed by Claude Test.', host.t);
    const look = () => (api.routine as unknown as { assessLoot(): { ready: unknown[] } }).assessLoot();
    for (let i = 0; i < 10; i++) { expect(look().ready.length).toBe(10); host.t += 400; }
    expect(planned).toHaveBeenCalledTimes(10);
    host.me.y += 1.9;
    look();
    expect(planned).toHaveBeenCalledTimes(10);
    host.me.y += 0.2;
    look();
    expect(planned).toHaveBeenCalledTimes(20);
    host.t += 4900;
    look();
    expect(planned).toHaveBeenCalledTimes(20);
    host.t += 100;
    look();
    expect(planned).toHaveBeenCalledTimes(30);
  });

  it('Loot switched off with lootReach cleared in the same call: the open corpse is still closed', async () => {
    inFlight(() => {
      api.routine.lootReach = null;
      api.routine.setModule('looting', false);
      api.routine.setSetting('EnableLooting', false);
    });
    corpse(C, three());
    start();
    kill();
    await tick(15_000);
    expect(picks.length).toBe(1);
    expect(host.inv.map((i) => i.guid)).toEqual([C + 1]);
    expect(host.container).toBeNull();
  });

  it('a corpse that never opens is tried at 0, 30 and 60 s, then let go', async () => {
    host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); uses.push({ guid: g, at: host.t }); return true; };
    corpse(C);
    start();
    kill();
    await tick(200_000);
    // The first Use of each try (a try sends a second Use when the first is not answered).
    const tries = uses.map((u) => u.at).filter((t, i, all) => i === 0 || t - all[i - 1] > 10_000);
    expect(tries.length).toBe(3);
    expect(tries[1] - tries[0]).toBeGreaterThanOrEqual(29_500);
    expect(tries[1] - tries[0]).toBeLessThan(33_000);
    expect(tries[2] - tries[1]).toBeGreaterThanOrEqual(29_500);
    expect(tries[2] - tries[1]).toBeLessThan(33_000);
  });

  const stone = { guid: C + 1, name: 'Minor Mana Stone', itemType: 0x80000 };
  const donor = { guid: C + 2, name: 'Amethyst Ring', itemType: 0x8, uiEffects: 1 };
  const manaSetup = () => {
    host.inv = [{ guid: 0x90000001, name: 'Minor Mana Stone', where: 'main pack', itemType: 0x80000 } as AgentItem];
    host.appraisals.set(donor.guid, 'Amethyst Ring');
    host.appraisalDatas.set(donor.guid, { int: { 105: 5, 107: 5000 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    corpse(C, [stone, donor]);
  };
  const manaProfile = (assist: boolean) => {
    const vtank = { ...emptyVtankData(), consumables: ['Minor Mana Stone'] };
    return profile({ ...lootAssistSettings(assist), EnableLooting: true, DreamWeaveLootAssist: assist }, { loot: [], vtank });
  };

  it('mana stones and donors on the corpse and in the Consumables tab: none taken, none drained', async () => {
    const useOn = vi.spyOn(api, 'useOn');
    manaSetup();
    start(manaProfile(true));
    kill();
    await tick(15_000);
    expect(used(C)).toBeGreaterThan(0);
    expect(picks).toEqual([]);
    expect(useOn).not.toHaveBeenCalled();
  });

  it('the control: with the assist off the same corpse gives up its stone and donor', async () => {
    manaSetup();
    start(manaProfile(false));
    kill();
    await tick(15_000);
    expect(picked(stone.guid)).toBe(1);
    expect(picked(donor.guid)).toBe(1);
  });

  it('a donor taken before the assist was switched on is not drained under it', () => {
    host.inv = [
      { guid: 0x90000001, name: 'Minor Mana Stone', where: 'main pack', itemType: 0x80000 } as AgentItem,
      { guid: donor.guid, name: donor.name, where: 'main pack', itemType: 0x8 } as AgentItem,
    ];
    host.appraised.push(donor.guid);
    host.appraisalDatas.set(donor.guid, { int: { 105: 5, 107: 5000 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    const extras = new LootExtras(api, () => host.t, () => {});
    const view = { guid: donor.guid, name: donor.name, itemType: 0x8, uiEffects: 1 };
    const props = { int: { 105: 5, 107: 5000 } };
    expect(extras.itemAction(view, props, ['Minor Mana Stone'], {})).toBe('donor');
    expect(extras.step(['Minor Mana Stone'], lootAssistSettings(true))).toBeNull();
    expect(extras.step(['Minor Mana Stone'], {})?.label).toBe('drain Amethyst Ring into Minor Mana Stone');
  });

  it('a scroll the character can learn is taken and read', async () => {
    const scroll = { guid: C + 1, name: 'Scroll of Flame Bolt II', itemType: 0x2000 };
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map([[1, { name: 'Flame Bolt II', school: 1, power: 50 }]]) });
    host.skillList = () => [{ id: 34, name: 'War Magic', training: 'trained', base: 100, buffed: 100 }] as never;
    host.appraisals.set(scroll.guid, 'Scroll of Flame Bolt II');
    const usePlain = host.use;
    host.use = (g: number) => {
      if (g !== scroll.guid) return usePlain(g);
      host.sent.push(`read ${g.toString(16)}`);
      host.inv = host.inv.filter((i) => i.guid !== g);
      return true;
    };
    corpse(C, [scroll]);
    start(profile({}, { loot: [] }));
    kill();
    await tick(20_000);
    expect(picked(scroll.guid)).toBe(1);
    expect(host.sent).toContain(`read ${scroll.guid.toString(16)}`);
  });

  const bags = () => {
    const bag = (guid: number) => ({ guid, name: 'Salvaged Iron (30)', where: 'main pack', itemType: 0x40000000, materialType: 57, workmanship: 3, structure: 30, value: 100 }) as unknown as AgentItem;
    host.inv = [{ guid: 0x90000010, name: 'Ust', where: 'main pack', itemType: 0x20000000 } as AgentItem, bag(0x90000011), bag(0x90000012)];
    (host as unknown as { salvage: () => boolean }).salvage = () => true;
    return vi.spyOn(api, 'salvage').mockResolvedValue({ ok: true, message: 'salvaged' });
  };

  it('CombineSalvage off: two partial bags stay two', async () => {
    const salvage = bags();
    start();
    await tick(10_000);
    expect(salvage).not.toHaveBeenCalled();
  });

  it('the control: with CombineSalvage on the two bags are combined', async () => {
    const salvage = bags();
    start(profile({ CombineSalvage: true }));
    await tick(10_000);
    expect(salvage).toHaveBeenCalled();
  });

  /** A loot with the first item in flight: it arrives 1 s after `then` runs. */
  const inFlight = (then: () => void) => {
    let done = false;
    onPick = (g) => {
      if (done) return false;
      done = true;
      then();
      setTimeout(() => arrive(g), 1000);
      return true;
    };
  };

  it('Loot switched off with a corpse open: at most the item in flight arrives, and the corpse is closed', async () => {
    inFlight(() => {
      api.routine.setModule('looting', false);
      for (const [k, v] of Object.entries(lootAssistSettings(false))) api.routine.setSetting(k, v);
    });
    corpse(C, three());
    start();
    kill();
    await tick(15_000);
    expect(picks.length).toBe(1);
    expect(host.inv.map((i) => i.guid)).toEqual([C + 1]);
    expect(host.container).toBeNull();
  });

  it('a rules edit mid-loot calls nothing off: the loot takes what it was taking', async () => {
    inFlight(() => { api.routine.update(profile({}, { loot: [KEEP, KEEP] })); });
    corpse(C, three());
    start();
    kill();
    await tick(15_000);
    expect(host.inv.map((i) => i.guid)).toEqual([C + 1, C + 2, C + 3]);
    expect(uses.length).toBe(2);
  });

  it('the run stopped with a corpse open: at most the item in flight arrives, and the corpse is closed', async () => {
    inFlight(() => { api.routine.stop(); });
    corpse(C, three());
    start();
    kill();
    await tick(15_000);
    expect(picks.length).toBe(1);
    expect(host.inv.map((i) => i.guid)).toEqual([C + 1]);
    expect(host.container).toBeNull();
    expect(used(C)).toBe(2);
  });

  it('the run stopped before the corpse is used: it is not opened', async () => {
    host.me.combatMode = 'melee';
    corpse(C);
    start();
    kill();
    await tick(600); // the loot is settling into peace
    expect(used(C)).toBe(0);
    api.routine.stop();
    await tick(10_000);
    expect(used(C)).toBe(0);
  });

  it('Loot switched off before the corpse is used and on again: the corpse is still owed, and looted', async () => {
    host.me.combatMode = 'melee';
    corpse(C);
    start();
    kill();
    const loot = (on: boolean) => {
      api.routine.setModule('looting', on);
      for (const [n, v] of Object.entries(lootAssistSettings(on))) api.routine.setSetting(n, v);
    };
    await tick(600); // the loot is settling into peace
    loot(false);
    await tick(5000);
    expect(used(C)).toBe(0);
    loot(true);
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
  });

  it('the setting absent: a kill is owed 120 s and the reach is CorpseApproachRange-Max', async () => {
    host.t = 400_000;
    const plain = (s: Record<string, number> = {}) => ({ ...profile(), settings: { AttackDistance: 20, EnableLooting: true, EnableBuffing: false, ...s } });
    corpse(C, undefined, 80, 35); // 15 m: past the assist's reach set below, inside CorpseApproachRange-Max
    start(plain({ 'CorpseApproachRange-Max': 20 }), ARM);
    expect(api.routine.lootAssist()).toBeNull();
    kill(121_000);
    await tick(10_000);
    expect(used(C)).toBe(0);
    kill(100_000);
    await tick(20_000);
    expect(picked(C + 1)).toBe(1);
  });

  // ── one corpse never stands for another kill of the same name ──

  const near = C + 0x10;
  const coin = (c: number): Item[] => [{ guid: c + 1, name: 'Pyreals' }];

  it('two kills of one name, a far corpse in sight first: the near one is still looted', async () => {
    corpse(C, coin(C), 80, 5);
    start();
    kill();
    kill();
    await tick(1500);
    corpse(near, coin(near), 80, 21);
    await tick(10_000);
    expect(picked(near + 1)).toBe(1);
  });

  it("a stranger's far corpse of the same name does not lose your own", async () => {
    corpse(C, coin(C), 80, 5, 'Somebody Else');
    start();
    kill();
    await tick(1500);
    corpse(near, coin(near), 80, 21);
    await tick(10_000);
    expect(picked(near + 1)).toBe(1);
    expect(used(C)).toBe(0);
  });

  it('looting an older corpse of the same name leaves the fresh kill its own', async () => {
    corpse(C, coin(C), 80, 40);
    start();
    kill();
    await tick(2000);
    kill();
    host.me.y = 37; // the first corpse is now in reach, the second has not appeared
    await tick(1500);
    corpse(near, coin(near), 80, 39);
    await tick(10_000);
    expect(picked(C + 1)).toBe(1);
    expect(picked(near + 1)).toBe(1);
  });

  it("five kills of one name within 3 s, two out of reach, a stranger's corpse among them: three looted", async () => {
    const mine = [[80, 22], [80, 40], [81, 23], [80, 5], [79, 24]].map(([x, y], i) => ({ g: C + 0x10 * (i + 1), x, y }));
    const theirs = C + 0x100;
    start();
    for (const [i, m] of mine.entries()) {
      kill();
      await tick(300);
      corpse(m.g, coin(m.g), m.x, m.y);
      if (i === 1) corpse(theirs, coin(theirs), 82, 22, 'Somebody Else');
      await tick(300);
    }
    await tick(30_000);
    expect(mine.map((m) => picked(m.g + 1))).toEqual([1, 0, 1, 0, 1]);
    expect([used(mine[1].g), used(mine[3].g), used(theirs)]).toEqual([0, 0, 0]);
  });

  it('one far corpse is counted for one kill only: the second is still waited for', async () => {
    corpse(C, coin(C), 80, 5);
    start();
    kill();
    kill();
    await tick(1000);
    expect(look().awaited).toBe(true);
  });

  it('an older corpse of the same name does not end the wait for a fresh kill', async () => {
    corpse(C, coin(C), 80, 5);
    start();
    await tick(3000);
    kill();
    expect(look().awaited).toBe(true);
  });

  it('a corpse that never gets a description is not looted', async () => {
    corpse(C);
    host.appraisals.delete(C);
    start();
    kill();
    await tick(40_000);
    expect(used(C)).toBe(0);
  });

  it('the walk to a corpse takes no drop', async () => {
    const walk = vi.spyOn(api, 'walkTo');
    corpse(C, coin(C), 80, 27); // 7 m
    start();
    kill();
    await tick(8000);
    const to = walk.mock.calls.filter((c) => c[0] === C);
    expect(to.length).toBeGreaterThan(0);
    expect(to.every((c) => c[1]?.noDrops === true)).toBe(true);
  });

  // ── a container that is open ──

  it('a container the player left open holds the patrol and the buffs 10 s, no longer; the corpse stays owed', async () => {
    const seen = watchDecide();
    start(profile({ EnableNav: true, EnableBuffing: true }, { ...patrol(), modules: { ...ALL_MODULES_OFF, buffs: true, combat: true, looting: true, inventory: true, navigation: true } }));
    host.container = { guid: 0x80007900, items: [] };
    corpse(C);
    kill();
    await tick(8000);
    expect(host.me.y).toBe(20);
    expect(used(C)).toBe(0);
    await tick(5000);
    expect(host.me.y).toBeGreaterThan(20.5);
    expect(seen.at(-1)!.buffing).toBe(true);
    expect(host.me.y).toBeLessThan(32); // still beside the corpse, in the middle of the leg
    host.container = null;
    await tick(5000); // the leg is broken off for it
    expect(picked(C + 1)).toBe(1);
  });

  it("the looting's own Use answered after its timeout: that corpse is not taken for the player's", async () => {
    const plain = host.use;
    let asked = false;
    let late = false;
    host.use = (g: number) => {
      if (g !== C || late) return plain(g);
      host.sent.push(`use ${g.toString(16)}`);
      uses.push({ guid: g, at: host.t });
      if (!asked) {
        asked = true;
        setTimeout(() => { late = true; host.container = { guid: C, items: [...contents.get(C)!] }; }, 9000);
      }
      return true;
    };
    corpse(C, coin(C));
    start();
    kill();
    await tick(12_000);
    expect(host.container?.guid).toBe(C);
    corpse(near, coin(near), 81, 23);
    kill();
    await tick(8000);
    expect(picked(near + 1)).toBe(1);
    await tick(30_000);
    expect(picked(C + 1)).toBe(1);
    expect(host.container).toBeNull();
  });

  it('a corpse the looting left open is still its own after a new start, and is closed', async () => {
    const foe = 0x80006100;
    let broke = false;
    onPick = (g) => {
      arrive(g);
      if (!broke) { broke = true; monster(foe, 80, 22); setTimeout(() => { api.attack(foe); }, 0); }
      return true;
    };
    corpse(C, three());
    start();
    kill();
    await tick(3000);
    expect(host.container?.guid).toBe(C);
    api.routine.stop();
    host.objs.delete(foe);
    await tick(2000);
    start();
    await tick(10_000);
    expect(picked(C + 3)).toBe(1);
    expect(host.container).toBeNull();
  });

  // ── healing before the overdue corpse; the cost of looking for blows ──

  it('a corpse overdue with monsters in range: a recharge still comes first', async () => {
    const order: string[] = [];
    let hurt = false;
    const real = VtMacro.prototype.decide;
    vi.spyOn(VtMacro.prototype, 'decide').mockImplementation(function (this: VtMacro, ...a: Parameters<VtMacro['decide']>) {
      const o = a[2] as { combat: boolean; buffing: boolean };
      if (!o.combat && !o.buffing) {
        if (!hurt) return null;
        hurt = false;
        return { label: 'recharge: test', run: async () => { order.push(`heal after ${used(C)} uses`); return { ok: true, message: 'healed' }; } };
      }
      return real.apply(this, a);
    });
    corpse(C);
    monster(0x80006100, 80, 32); // 12 m
    start();
    kill();
    await tick(7000);
    hurt = true;
    await tick(6000);
    expect(order).toEqual(['heal after 0 uses']);
    expect(picked(C + 1)).toBe(1);
  });

  it('the look for blows is kept 250 ms, and not taken with no corpse waiting', () => {
    const looked = vi.spyOn(api, 'attackersOfMe');
    const engine = api.routine as unknown as { underAttack(): boolean; corpseStarved(r: unknown[], n: unknown[]): boolean };
    engine.corpseStarved([], []);
    expect(looked).not.toHaveBeenCalled();
    engine.underAttack();
    host.t += 249;
    engine.underAttack();
    expect(looked).toHaveBeenCalledTimes(1);
    host.t += 1;
    engine.underAttack();
    expect(looked).toHaveBeenCalledTimes(2);
  });

  // ── the step a corpse appears, before its description has answered ──

  const run25: LootReach = { kind: 'walk', meters: 25 };
  /** A route that leads far past the corpse: points 60 m and 90 m on. */
  const longPatrol = (): Partial<RoutineProfile> => {
    const o = toGlobal(HOLTBURG, 80, 20);
    const at = (dy: number) => mapCoordsText({ x: o.x, y: o.y + dy });
    return {
      modules: { ...ALL_MODULES_OFF, combat: true, looting: true, inventory: true, navigation: true },
      routes: [{ name: 'Loop', mode: 'circular', points: [at(60), at(90)] }], navRoute: 'Loop',
    };
  };
  /** Appraisals answer this long after they are asked. */
  const slowAppraisals = (ms: number) => {
    const asked = new Map<number, number>();
    const ask = host.appraise;
    const answer = host.appraisal;
    host.appraise = (g: number, quiet?: boolean) => { if (!asked.has(g)) asked.set(g, host.t); ask(g, quiet); };
    host.appraisal = (g: number) => (host.t - (asked.get(g) ?? host.t) >= ms ? answer(g) : null);
  };

  it.each([0, 300])('a corpse appearing on patrol is taken before the character moves (description after %i ms)', async (ms) => {
    slowAppraisals(ms);
    const at: number[] = [];
    onPick = (g) => { at.push(host.me.y); arrive(g); return true; };
    start(profile({ EnableNav: true }, longPatrol()), run25);
    kill();
    await tick(1500);
    corpse(C, coin(C), 80, 21);
    await tick(5000);
    expect(at).toEqual([20]);
  });

  it('in an Attack-only run with a buff due, a corpse just appeared is looted before the buff', async () => {
    slowAppraisals(300);
    const steps: string[] = [];
    const engine = api.routine as unknown as { run(s: Array<{ kind: string }>, ...a: unknown[]): Promise<unknown> };
    const real = engine.run.bind(api.routine);
    vi.spyOn(engine, 'run').mockImplementation((list, ...a) => { steps.push(...list.map((x) => x.kind)); return real(list, ...a); });
    start(profile({ EnableBuffing: true, BuffSet: 'Self' }, {
      vtank: undefined, modules: { ...ALL_MODULES_OFF, buffs: true, combat: true, looting: true, inventory: true },
      buffSets: [{ name: 'Self', spells: [{ spell: 'Strength Self I' }], rebuffBelowSeconds: 600 }],
    }));
    kill();
    await tick(1500);
    expect(steps).toEqual([]);
    corpse(C, coin(C), 80, 21);
    await tick(5000);
    expect(steps[0]).toBe('loot-nearby');
  });

  it('a description that never comes holds the patrol 5 s from the corpse, not once per try', async () => {
    start(profile({ EnableNav: true }, longPatrol()), run25);
    kill();
    await tick(1500);
    corpse(C, coin(C), 80, 21);
    host.appraisals.delete(C);
    await tick(4500);
    expect(host.me.y).toBe(20);
    await tick(1500);
    expect(host.me.y).toBeGreaterThan(20.5);
  });

  // ── whose open container it is ──

  it('a corpse the loot closed and the player then opens by hand is looted and left open', async () => {
    host.freeSlots = 5;
    let full = true;
    let refused = false;
    onPick = () => {
      if (!full) return false;
      refused = true;
      api.pushChat('Claude Test is completely full!', 0x1a);
      return true;
    };
    corpse(C, coin(C));
    start();
    kill();
    await tick(12_000);
    expect(refused).toBe(true);
    expect(host.inv.some((i) => i.guid === C + 1)).toBe(false);
    expect(host.container).toBeNull();
    host.container = { guid: C, items: [...contents.get(C)!] };
    host.freeSlots = 40;
    full = false;
    await tick(5000);
    expect(host.inv.some((i) => i.guid === C + 1)).toBe(true);
    expect(host.container?.guid).toBe(C);
  });

  it("a corpse the player had open stays the player's after its loot: no other corpse is started over it", async () => {
    corpse(C, coin(C));
    start();
    host.container = { guid: C, items: [...contents.get(C)!] };
    await tick(4000);
    expect(picked(C + 1)).toBe(1);
    corpse(near, coin(near), 81, 23);
    await tick(20_000);
    expect(used(near)).toBe(0);
    expect(host.container?.guid).toBe(C);
    host.container = null;
    await tick(5000);
    expect(picked(near + 1)).toBe(1);
  });

  it('a second container the player opens is stood for its own 10 s', async () => {
    start();
    host.container = { guid: 0x80007900, items: [] };
    corpse(C, coin(C));
    await tick(12_000);
    expect(look().awaited).toBe(false);
    host.container = null;
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
    host.container = { guid: 0x80007a00, items: [] };
    corpse(near, coin(near), 81, 23);
    await tick(2000);
    expect(look().awaited).toBe(true);
  });

  it('a corpse whose loot was replaced before it opened is still the looting\'s when it does', async () => {
    const plain = host.use;
    let asked = false;
    let late = false;
    host.use = (g: number) => {
      if (g !== C || late) return plain(g);
      host.sent.push(`use ${g.toString(16)}`);
      uses.push({ guid: g, at: host.t });
      if (!asked) {
        asked = true;
        // The run is stopped and another order replaces the loot; the corpse opens afterwards.
        setTimeout(() => { api.routine.stop(); api.stopMoving(); }, 0);
        setTimeout(() => { late = true; host.container = { guid: C, items: [...contents.get(C)!] }; }, 1500);
      }
      return true;
    };
    corpse(C, coin(C));
    start();
    kill();
    await tick(6000);
    expect(host.container?.guid).toBe(C);
    start();
    await tick(6000);
    expect(picked(C + 1)).toBe(1);
    expect(host.container).toBeNull();
  });

  it('ten items and the pack filling: left within seconds, not finished, and the rest taken when there is room', async () => {
    host.freeSlots = 3;
    const items = Array.from({ length: 10 }, (_, i) => ({ guid: C + i + 1, name: `Gold Ring ${i + 1}` }));
    let afterFull = 0;
    onPick = (g) => {
      if (host.freeSlots > 0) { host.freeSlots--; arrive(g); return true; }
      afterFull++;
      api.pushChat('Unable to put Gold Ring into container', 0x1a);
      return true;
    };
    corpse(C, items);
    start();
    kill();
    await tick(15_000);
    expect(afterFull).toBe(1);
    expect(host.container).toBeNull();
    expect(host.inv.length).toBe(3);
    host.freeSlots = 40;
    await tick(30_000);
    expect(host.inv.length).toBe(10);
  });

  // ── room is counted over all your packs ──

  /** Free slots in the main pack and in one side pack, as the host's packs() reports them. */
  const packsFree = (main: number, side: number) => {
    const free = { main, side };
    host.freeSlots = main;
    Object.assign(host, { packs: () => [{ slot: 0, guid: 0x50000001, capacity: 102, count: 102 - free.main }, { slot: 1, guid: 0x90000100, capacity: 24, count: 24 - free.side }] });
    return free;
  };

  it('2 free slots in the main pack and 24 in a side pack: the corpse is looted', async () => {
    packsFree(2, 24);
    corpse(C, coin(C));
    start();
    kill();
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
    expect(api.routine.lootAssist()).toMatchObject({ freeSlots: 26, stopped: null });
  });

  it('2 free slots in all your packs: no corpse is started, and it says why', async () => {
    packsFree(1, 1);
    corpse(C, coin(C));
    start();
    kill();
    await tick(5000);
    expect(used(C)).toBe(0);
    expect(api.routine.lootAssist()).toMatchObject({ freeSlots: 2, stopped: 'pack' });
  });

  it('every pack full: it stops and says why; room in a side pack alone starts it again', async () => {
    const free = packsFree(0, 0);
    corpse(C, coin(C));
    start();
    kill();
    await tick(5000);
    expect(used(C)).toBe(0);
    expect(api.routine.lootAssist()).toMatchObject({ freeSlots: 0, stopped: 'pack' });
    free.side = 24;
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
  });

  it('a corpse left for want of room is taken up as soon as a side pack has some', async () => {
    const free = packsFree(0, 3);
    let full = true;
    onPick = () => {
      if (!full) return false;
      free.side = 0;
      api.pushChat('Unable to put Pyreals into container', 0x1a);
      return true;
    };
    corpse(C, coin(C));
    start();
    kill();
    await tick(8000);
    expect(host.inv.some((i) => i.guid === C + 1)).toBe(false);
    full = false;
    free.side = 24;
    await tick(5000); // well inside the 30 s it would otherwise be left
    expect(host.inv.some((i) => i.guid === C + 1)).toBe(true);
  });

  it('a refusal while a side pack still shows room is not retried every step', async () => {
    packsFree(0, 5);
    onPick = () => { api.pushChat('Claude Test is completely full!', 0x1a); return true; };
    corpse(C, coin(C));
    start();
    kill();
    await tick(25_000);
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.length).toBeLessThanOrEqual(3);
  });

  // ── which corpses are examined ──

  it('a corpse of yours in reach with no kill in the list is looted', async () => {
    corpse(C, coin(C));
    start();
    await tick(5000);
    expect(picked(C + 1)).toBe(1);
  });

  it('one description is asked at a time for a corpse', async () => {
    const asked = vi.spyOn(api, 'appraise');
    corpse(C, coin(C));
    host.appraisals.delete(C);
    start();
    await tick(3000);
    expect(asked.mock.calls.filter((c) => c[0] === C).length).toBe(1);
  });

  it("a player's corpse is never looted, though its text says you killed it, in this run or a later one", async () => {
    host.add({ guid: 0x50000009, name: '+Bob Smith', itemType: 0x10, objectDescFlags: 0x8, x: 80, y: 30 });
    start();
    await tick(1000);
    host.objs.delete(0x50000009);
    host.add({ guid: C, name: 'Corpse of bob smith', objectDescFlags: 0x2000, x: 80, y: 23 });
    host.appraisals.set(C, 'Corpse of bob smith\nKilled by Claude Test.');
    contents.set(C, coin(C));
    await tick(10_000);
    expect(used(C)).toBe(0);
    api.routine.stop();
    start();
    await tick(10_000);
    expect(used(C)).toBe(0);
  });

  // ── the recharge before an overdue corpse, by the real planner ──

  it.skipIf(!existsSync(PORTAL))('a corpse overdue with monsters in range: the planner heals first (needs DAT files)', async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    type Spell = { name: string; category: number; school: number; bitfield: number; power: number; duration?: number };
    const table = new SpellTable(new DatReader(openDat(PORTAL).getFileData(0x0e00000e)!)) as unknown as { spells: Map<number, Spell> };
    const spell = (name: string, school: string, self: boolean) => {
      const [id, x] = [...table.spells].find(([, y]) => y.name === name)!;
      return { id, name, school, level: 1, category: x.category, power: x.power, duration: 0, ...(self ? { self } : {}) };
    };
    const id = spell('Heal Self I', 'Life', true).id;
    // With a bolt to throw, the planner fights the monster from where it stands, so it stays 12 m off.
    host.spells = () => [spell('Heal Self I', 'Life', true), spell('Flame Bolt I', 'War', false)];
    Object.assign(host, { spellTableData: () => table, skillList: () => [{ id: 33, name: 'Life Magic', training: 'trained', base: 100, buffed: 100 }, { id: 34, name: 'War Magic', training: 'trained', base: 100, buffed: 100 }] });
    // Hurt in the very step the corpse becomes overdue, so no earlier step could have healed.
    let hurt = false;
    const engine = api.routine as unknown as { corpseStarved(...a: unknown[]): boolean };
    const real = engine.corpseStarved.bind(api.routine);
    vi.spyOn(engine, 'corpseStarved').mockImplementation((...a) => {
      const due = real(...a);
      if (due && !hurt) { hurt = true; host.me.health.current = Math.round(host.me.health.max * 0.3); }
      return due;
    });
    corpse(C, coin(C));
    monster(0x80006100, 80, 32); // 12 m
    start();
    kill();
    await tick(14_000);
    expect(hurt).toBe(true);
    const cast = host.sent.indexOf(`cast ${id} self`);
    expect(cast).toBeGreaterThanOrEqual(0);
    const opened = host.sent.indexOf(`use ${C.toString(16)}`);
    expect(opened === -1 || cast < opened).toBe(true);
  });

  // ── a corpse that becomes ready breaks off the route leg under way ──

  /** One leg, 60 m due north, walked once. */
  const oneWay = (): Partial<RoutineProfile> => {
    const o = toGlobal(HOLTBURG, 80, 20);
    return {
      modules: { ...ALL_MODULES_OFF, combat: true, looting: true, inventory: true, navigation: true },
      routes: [{ name: 'Out', mode: 'once', points: [mapCoordsText({ x: o.x, y: o.y + 60 })] }], navRoute: 'Out',
    };
  };
  const brokenOff = () => api.routine.history().filter((l) => /route walk broken off: a corpse/.test(l)).length;

  it('a kill in the middle of a one-way leg is looted, then the leg goes on to its point', async () => {
    const at: number[] = [];
    onPick = (g) => { at.push(host.me.y); arrive(g); return true; };
    start(profile({ EnableNav: true }, oneWay()));
    await tick(2000);
    expect(host.me.y).toBeGreaterThan(21); // under way
    kill();
    corpse(C, coin(C), 80, host.me.y + 1);
    await tick(6000);
    expect(at.length).toBe(1);
    expect(at[0]).toBeLessThan(50);
    await tick(30_000);
    expect(host.me.y).toBeGreaterThan(77); // within the arrival range of the point at 80
    expect(brokenOff()).toBe(1);
  });

  /** A loop past a corpse, out to 60 m and back. */
  const loop60 = (): Partial<RoutineProfile> => {
    const o = toGlobal(HOLTBURG, 80, 20);
    const at = (dy: number) => mapCoordsText({ x: o.x, y: o.y + dy });
    return { ...oneWay(), routes: [{ name: 'Out', mode: 'circular', points: [at(60), at(0)] }] };
  };

  it('the leg taken up again after the loot is the same one: on the way back, it goes on back', async () => {
    const at: number[] = [];
    onPick = (g) => { at.push(host.me.y); arrive(g); return true; };
    start(profile({ EnableNav: true }, loop60()));
    for (let i = 0; i < 60 && host.me.y < 75; i++) await tick(1000);
    for (let i = 0; i < 60 && host.me.y > 60; i++) await tick(500); // coming back south
    kill();
    corpse(C, coin(C), 80, host.me.y - 1);
    await tick(6000);
    expect(at.length).toBe(1);
    await tick(4000);
    expect(host.me.y).toBeLessThan(at[0] - 10);
    expect(brokenOff()).toBe(1);
  });

  it('a corpse that never opens, beside the route, breaks off no more legs than it has tries', async () => {
    host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); uses.push({ guid: g, at: host.t }); return true; };
    start(profile({ EnableNav: true }, loop60()));
    await tick(1000);
    corpse(C, coin(C), 81, 50);
    await tick(200_000);
    expect(brokenOff()).toBeGreaterThanOrEqual(1);
    expect(brokenOff()).toBeLessThanOrEqual(3);
  });

  it('a corpse that stays refused for a full pack breaks off three legs at most, and the route goes on', async () => {
    host.freeSlots = 5;
    onPick = () => { api.pushChat('Claude Test is completely full!', 0x1a); return true; };
    start(profile({ EnableNav: true }, loop60()));
    await tick(1000);
    corpse(C, coin(C), 81, 50);
    let far = 0;
    for (let i = 0; i < 300; i++) { await tick(1000); if (host.me.y > 75) far++; }
    expect(brokenOff()).toBe(3);
    expect(far).toBeGreaterThan(5);
  });

  it.each([
    ['Attack off', { EnableCombat: false }, { modules: { ...ALL_MODULES_OFF, looting: true, inventory: true, navigation: true } }],
    ['without the setting', { ...lootAssistSettings(false), EnableLooting: true }, {}],
  ])('%s, a leg is not broken off for a corpse', async (_name, settings, over) => {
    const stop = vi.spyOn(api, 'stopMoving');
    start(profile({ EnableNav: true, ...settings }, { ...oneWay(), ...over }));
    await tick(2000);
    kill();
    corpse(C, coin(C), 80, host.me.y + 1);
    await tick(6000);
    expect(host.me.y).toBeGreaterThan(50);
    expect(stop).not.toHaveBeenCalled();
  });

  it('a leg plans a walk to a corpse no more than once in 5 s, however far it has come', async () => {
    const planned = vi.spyOn(api, 'corpseWalk').mockReturnValue('none');
    start(profile({ EnableNav: true }, oneWay()), { kind: 'walk', meters: 100 });
    await tick(1000);
    corpse(C, coin(C), 90, 50);
    await tick(10_000);
    expect(host.me.y).toBeGreaterThan(40); // one leg, walked through
    expect(planned.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(planned.mock.calls.length).toBeLessThanOrEqual(4);
  });

  // ── a monster in range that the macro will not fight ──

  it.each([['range', ARM], ['walk', { kind: 'walk', meters: 25 } as LootReach]])('a monster 18 m off that the macro will not fight does not keep the corpse from being looted (%s reach)', async (_name, reach) => {
    const foe = 0x80006100;
    // As the macro's own pool would answer for one with no line of fire, set aside or unreachable.
    vi.spyOn(VtMacro.prototype, 'wouldEngage').mockReturnValue((o) => o.guid !== foe);
    monster(foe, 98, 40);
    start(profile({ EnableNav: true }, oneWay()), reach);
    for (let i = 0; i < 40 && host.me.y < 36; i++) await tick(250);
    kill();
    corpse(C, coin(C), 81, 40);
    await tick(8000);
    expect(picked(C + 1)).toBe(1);
    expect(brokenOff()).toBe(1);
    await tick(30_000);
    expect(host.me.y).toBeGreaterThan(77);
  });

  it('a monster 18 m off that the macro would fight still keeps the corpse waiting', async () => {
    vi.spyOn(VtMacro.prototype, 'wouldEngage').mockReturnValue(() => true);
    monster(0x80006100, 98, 23);
    corpse(C, coin(C));
    start();
    kill();
    await tick(6000);
    expect(used(C)).toBe(0);
  });
});
