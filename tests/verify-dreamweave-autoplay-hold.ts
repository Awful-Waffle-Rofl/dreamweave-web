/**
 * Strict fightLoot kill cycle (Phase 3 F12), page side: AutoPlayController.pause / resume (a hold that keeps the run), the page's `autoplay({ hold })` over it, the
 * turn-on phase trace, and the tool and port answers that carry `held`. On the real routine engine and the fake host, as tests/verify-dreamweave-autoplay-agent-bridge.ts.
 *
 *  - a hold pauses the engine and keeps the run: a resume gathers no loadout and picks no weapon again, where a stop and start does both;
 *  - while held nothing is attacked; after the resume the fight goes on; every stop and every new start ends the hold;
 *  - the quest-target rule and the bridge's kill and blow counts survive a hold;
 *  - a hold with no run going is refused, with the reason;
 *  - each turn-on phase has a trace line, so the wait from a start to the first swing can be named.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { createEngageFilter } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AutoPlayController, HOLD_MAX_MS, type AutoPlayDeps } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { DEATH_POLL_MS, makeAgentAutoplay, type AgentAutoplayDeps } from '../packages/renderer/src/dreamweave/autoplay/agentAutoplay.ts';
import { autoplayOutput } from '../tools/ac-agent/tools.ts';
import { autoplayAnswer } from '../tools/playtest/session.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const HEAVY = 44;
const GOLEM = 0x80001101;
const WASP = 0x80001102;
const GOLEM2 = 0x80001103;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const SPELL_TABLE = { spells: new Map([[27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }]]) };
const NAMES = new Map<number, { name: string; wcid: number }>([[GOLEM, { name: 'Sparring Golem', wcid: 12698 }], [WASP, { name: 'Carpenter Wasp', wcid: 12704 }], [GOLEM2, { name: 'Sparring Golem', wcid: 12698 }]]);
const describeGuid = (g: number) => NAMES.get(g >>> 0) ?? null;
void HOLTBURG;

describe('a hold keeps the run; a resume starts nothing', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let traces: string[];
  let loadouts: number;
  let runtimes: number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    traces = [];
    loadouts = 0;
    runtimes = 0;
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE;
    host.lineOfFire = () => ({ dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons')];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    host.me.x = 96;
    host.me.y = 96;
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: () => 10 });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    engageRangeM: () => 8, startRuntime: () => { runtimes++; }, routine: () => api.routine, loadout: async () => { loadouts++; return input(); }, threadState: () => 'outside', engage: engage(),
    say: (l) => { said.push(l); }, now: () => host.now(), trace: (t) => { traces.push(t); }, ...over,
  });
  const monster = (guid: number, north: number) => host.add({ guid, name: NAMES.get(guid)?.name ?? 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96, y: 96 + north });
  const attacks = (g: number) => host.sent.filter((x) => x.startsWith(`attack ${g.toString(16)} `)).length;
  const probe = (g: number) => api.routine.targetFilter!({ guid: g, dist: 4, bearing: 0 });

  it('pause holds the engine (paused, still on), resume carries on, and neither gathers the loadout or starts the runtime again', async () => {
    monster(GOLEM, 5);
    const c = controller();
    await c.setRun(true, false, (g) => g === GOLEM);
    expect(c.state.fight).toBe(true);
    expect([loadouts, runtimes]).toEqual([1, 1]);
    await step(3000);
    expect(attacks(GOLEM)).toBeGreaterThan(0);

    expect(c.pause()).toBe(true);
    expect(c.isHeld).toBe(true);
    expect(c.state.fight).toBe(true);
    expect(api.routine.status().paused).toBe(true);
    expect(api.routine.status().running).toBe(true);
    const during = attacks(GOLEM);
    // Stop Moving (the pause's) ended the attack chain: the fake host does not model the server dropping it.
    host.pending = false;
    await step(3000);
    expect(attacks(GOLEM)).toBe(during);

    expect(c.resume()).toBe(true);
    expect(c.isHeld).toBe(false);
    expect(api.routine.status().paused).toBe(false);
    await step(4000);
    expect(attacks(GOLEM)).toBeGreaterThan(during);
    // The whole cycle gathered once and started the runtime once.
    expect([loadouts, runtimes]).toEqual([1, 1]);
    c.stop('player');
  });

  it('a stop and start gathers the loadout again (the cost a hold avoids)', async () => {
    monster(GOLEM, 5);
    const c = controller();
    await c.setRun(true, false, (g) => g === GOLEM);
    await c.setRun(false, false);
    await c.setRun(true, false, (g) => g === GOLEM);
    expect(loadouts).toBe(2);
    c.stop('player');
  });

  it('the quest-target rule survives a hold: the wasp is still left alone after the resume', async () => {
    monster(GOLEM, 5);
    monster(WASP, 6);
    const c = controller();
    await c.setRun(true, false, (g) => g === GOLEM);
    expect(probe(WASP)).toBe(false);
    c.pause();
    expect(c.hasQuestTarget).toBe(true);
    c.resume();
    expect(c.hasQuestTarget).toBe(true);
    expect(probe(WASP)).toBe(false);
    expect(probe(GOLEM)).toBe(true);
    c.stop('player');
  });

  it('a stop ends the hold, and a hold with no run going is refused', async () => {
    monster(GOLEM, 5);
    const c = controller();
    expect(c.pause()).toBe(false);
    expect(c.resume()).toBe(false);
    await c.setRun(true, false);
    expect(c.pause()).toBe(true);
    c.stop('player');
    expect(c.isHeld).toBe(false);
    expect(c.pause()).toBe(false);
    expect(c.resume()).toBe(false);
    // A new run is not born held.
    await c.setRun(true, false);
    expect(c.isHeld).toBe(false);
    expect(api.routine.status().paused).toBe(false);
    // The engine stopping itself (the character died) ends it too.
    c.pause();
    api.routine.stop('died', 'died');
    expect(c.isHeld).toBe(false);
    expect(c.resume()).toBe(false);
  });

  it('pause twice is one hold, resume of a run that is not held is a no-op that answers true', async () => {
    const c = controller();
    await c.setRun(true, false);
    expect(c.resume()).toBe(true);
    expect(c.pause()).toBe(true);
    expect(c.pause()).toBe(true);
    expect(traces.filter((t) => /hold: paused/.test(t))).toHaveLength(1);
    expect(c.resume()).toBe(true);
    expect(c.resume()).toBe(true);
    expect(traces.filter((t) => /hold: resumed/.test(t))).toHaveLength(1);
    c.stop('player');
  });

  it('every turn-on phase has a trace line (runtime, gather, weapon pick, engine start, total); a hold traces too', async () => {
    monster(GOLEM, 5);
    const c = controller();
    await c.setRun(true, false);
    expect(traces.some((t) => /turn-on phase runtime: \d+ ms/.test(t))).toBe(true);
    expect(traces.some((t) => /turn-on phase gather \(loadout\): \d+ ms/.test(t))).toBe(true);
    expect(traces.some((t) => /turn-on phase weapon pick: \d+ ms/.test(t))).toBe(true);
    expect(traces.some((t) => /turn-on phase engine start: \d+ ms; turn-on total \d+ ms/.test(t))).toBe(true);
    expect(traces.every((t) => t.startsWith('[dwAutoplay] '))).toBe(true);
    c.stop('player');
  });

  describe('what the resume does after a loot (the loot leaves the character in peace)', () => {
    const afterIdx = (from: number, pred: (x: string) => boolean): number => { const i = host.sent.slice(from).findIndex(pred); return i < 0 ? -1 : from + i; };

    it('peace mode (client and server) after the pause: the resume sends mode melee, then a fresh attack on the quest target', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM);
      await step(3000);
      expect(attacks(GOLEM)).toBeGreaterThan(0);
      expect(host.me.combatMode).not.toBe('peace');
      expect(c.pause()).toBe(true);
      // What the loot does: peace in the client and the server, and Stop Moving ended the attack chain (the fake host does not drop it itself).
      host.me.combatMode = 'peace';
      (host.me as unknown as { serverMode?: string }).serverMode = 'peace';
      host.pending = false;
      const mark = host.sent.length;
      await step(1500);
      expect(host.sent.slice(mark).filter((x) => x.startsWith('mode ') || x.startsWith('attack '))).toEqual([]);
      expect(c.resume()).toBe(true);
      await step(4000);
      const mode = afterIdx(mark, (x) => x === 'mode melee');
      const attack = afterIdx(mark, (x) => x.startsWith(`attack ${GOLEM.toString(16)} `));
      expect(mode, host.sent.slice(mark).join(',')).toBeGreaterThan(-1);
      expect(attack, host.sent.slice(mark).join(',')).toBeGreaterThan(mode);
      c.stop('player');
    });

    it('combat mode kept through the hold (no stance change to forget the order): the resume still orders a fresh attack, because the pause dropped the macro\'s order (forgetMacroAttack)', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM);
      await step(3000);
      const before = attacks(GOLEM);
      expect(before).toBeGreaterThan(0);
      // The macro forgets its attack order on a pause (a stop did, controller.stop). The swing wait in flight at the pause also ends on the target-lost event of Stop Moving and
      // forgets it, so the behaviour below does not tell the call away; a pause between two decisions has only this call to do it, hence the call itself is pinned.
      const forget = vi.spyOn(api.routine, 'forgetMacroAttack');
      expect(c.pause()).toBe(true);
      expect(forget).toHaveBeenCalledTimes(1);
      // Stop Moving ended the attack chain; the stance is untouched.
      host.pending = false;
      const mark = host.sent.length;
      await step(1500);
      c.resume();
      await step(4000);
      expect(host.sent.slice(mark).filter((x) => x.startsWith('mode '))).toEqual([]);
      expect(attacks(GOLEM), host.sent.slice(mark).join(',')).toBeGreaterThan(before);
      c.stop('player');
    });

    it('the target died during the hold: the resume goes for the next quest monster, never the dead one', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM || g === GOLEM2);
      await step(3000);
      c.pause();
      host.pending = false;
      host.objs.delete(GOLEM);
      host.add({ guid: 0x800011f1, name: 'Corpse of Sparring Golem', objectDescFlags: 0x2000, x: 96, y: 101 });
      monster(GOLEM2, 6);
      await step(1000);
      const mark = host.sent.length;
      c.resume();
      await step(4000);
      expect(host.sent.slice(mark).some((x) => x.startsWith(`attack ${GOLEM2.toString(16)} `)), host.sent.slice(mark).join(',')).toBe(true);
      expect(host.sent.slice(mark).some((x) => x.startsWith(`attack ${GOLEM.toString(16)} `))).toBe(false);
      c.stop('player');
    });

    it('a quest monster that appears during the hold is fought after the resume; one that is not a quest target is left alone', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false, (g) => g === GOLEM || g === GOLEM2);
      await step(3000);
      c.pause();
      host.pending = false;
      host.objs.delete(GOLEM);
      await step(500);
      monster(GOLEM2, 6);
      monster(WASP, 5);
      await step(1000);
      const mark = host.sent.length;
      c.resume();
      await step(4000);
      expect(host.sent.slice(mark).some((x) => x.startsWith(`attack ${GOLEM2.toString(16)} `)), host.sent.slice(mark).join(',')).toBe(true);
      expect(host.sent.slice(mark).some((x) => x.startsWith(`attack ${WASP.toString(16)} `))).toBe(false);
      c.stop('player');
    });
  });

  describe('everything that ends the run ends the hold', () => {
    const held = async (): Promise<AutoPlayController> => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false);
      expect(c.pause()).toBe(true);
      expect(c.isHeld).toBe(true);
      return c;
    };

    it('a portal (tick with teleporting)', async () => {
      const c = await held();
      c.tick({ teleporting: true });
      expect(c.isHeld).toBe(false);
      expect(c.state.fight).toBe(false);
      expect(c.lastStopReason).toBe('teleport');
      expect(c.resume()).toBe(false);
    });

    it('entering a Thread (onThreadState inside)', async () => {
      const c = await held();
      c.onThreadState('inside');
      expect(c.isHeld).toBe(false);
      expect(c.state.fight).toBe(false);
      expect(c.lastStopReason).toBe('thread');
    });

    it('the session ending (sessionEnded)', async () => {
      const c = await held();
      c.sessionEnded();
      expect(c.isHeld).toBe(false);
      expect(c.state.fight).toBe(false);
      expect(c.lastStopReason).toBe('logout');
    });

    it('a pause while a start is in flight is refused (the start would drop it)', async () => {
      monster(GOLEM, 5);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => { release = r; });
      const c = controller({ loadout: async () => { await gate; return input(); } });
      const starting = c.setRun(true, false);
      await Promise.resolve();
      expect(c.pause()).toBe(false);
      release();
      await starting;
      expect(c.pause()).toBe(true);
      c.stop('player');
    });
  });

  describe('the hold watchdog', () => {
    it('a hold nobody resumes ends the run with a trace line after HOLD_MAX_MS, and not before', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false);
      c.pause();
      host.t += HOLD_MAX_MS - 1000;
      c.tick({ teleporting: false });
      expect(c.isHeld).toBe(true);
      expect(c.state.fight).toBe(true);
      host.t += 2000;
      c.tick({ teleporting: false });
      expect(c.isHeld).toBe(false);
      expect(c.state.fight).toBe(false);
      expect(c.lastStopReason).toBe('fault');
      expect(traces.some((t) => t.includes(`hold: held for ${HOLD_MAX_MS / 1000 + 1} s with no resume (limit ${HOLD_MAX_MS / 1000} s); stopping the run`))).toBe(true);
      // A held loot with its retries lasts about 182 s: the limit must clear it.
      expect(HOLD_MAX_MS).toBeGreaterThanOrEqual(240_000);
    });

    it('a resume inside the limit resets it: a later hold gets its own HOLD_MAX_MS', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false);
      c.pause();
      host.t += HOLD_MAX_MS - 1000;
      c.resume();
      c.pause();
      host.t += HOLD_MAX_MS - 1000;
      c.tick({ teleporting: false });
      expect(c.isHeld).toBe(true);
      c.stop('player');
    });

    it('a start asked for with the same options while held ends the hold (it does not leave the run paused and answer ok)', async () => {
      monster(GOLEM, 5);
      const c = controller();
      await c.setRun(true, false);
      c.pause();
      await c.setRun(true, false);
      expect(c.isHeld).toBe(false);
      expect(api.routine.status().paused).toBe(false);
      expect(c.state.fight).toBe(true);
      expect([loadouts, runtimes]).toEqual([1, 1]);
      c.stop('player');
    });
  });

  describe('the page autoplay bridge with hold', () => {
    const bridge = (c: AutoPlayController, logs: string[], over: Partial<AgentAutoplayDeps> = {}) => makeAgentAutoplay({
      controller: () => c, threadState: () => 'outside', events: api, describe: describeGuid, every: () => () => undefined, log: (t) => { logs.push(t); }, trace: (t) => { logs.push(t); }, now: () => host.now(), ...over,
    });

    it('pause answers held, resume answers not held, both keep the run and ignore attack, nav and the quest list', async () => {
      monster(GOLEM, 5);
      const logs: string[] = [];
      const c = controller();
      const auto = bridge(c, logs);
      expect(await auto({ attack: true, nav: false, questTarget: [12698] })).toMatchObject({ ok: true });
      const p = await auto({ attack: false, nav: false, hold: 'pause' });
      expect(p).toMatchObject({ ok: true, held: true });
      expect(c.isHeld).toBe(true);
      expect(c.state.fight).toBe(true);
      const r = await auto({ attack: true, nav: false, hold: 'resume' });
      expect(r).toMatchObject({ ok: true, held: false });
      expect(c.isHeld).toBe(false);
      expect(loadouts).toBe(1);
      // The run is still the first one: a plain off now still reads its stop and count.
      expect(await auto({ attack: false, nav: false })).toMatchObject({ ok: true, stopReason: 'player' });
    });

    it('a hold with no run going is refused with the reason (and the last stop), so the caller starts afresh', async () => {
      const logs: string[] = [];
      const c = controller();
      const auto = bridge(c, logs);
      const p = await auto({ attack: false, nav: false, hold: 'pause' });
      expect(p).toMatchObject({ ok: false, held: false });
      expect(p).not.toHaveProperty('unsupported');
      expect(p.message).toMatch(/pause refused: no run is going/);
      await auto({ attack: true, nav: false });
      await auto({ attack: false, nav: false });
      const r = await auto({ attack: false, nav: false, hold: 'resume' });
      expect(r).toMatchObject({ ok: false, held: false, stopReason: 'player' });
      expect(r.message).toMatch(/resume refused: no run is going \(last stop: player\)/);
    });

    it('a driver without pause (an older controller) answers the refusal, not a throw', async () => {
      const logs: string[] = [];
      const c = controller();
      await c.setRun(true, false);
      const bare = { setRun: c.setRun.bind(c), get state() { return c.state; }, get lastStopReason() { return c.lastStopReason; } };
      const auto = makeAgentAutoplay({ controller: () => bare, threadState: () => 'outside', events: api, describe: describeGuid, every: () => () => undefined });
      // A page that cannot hold says so in a field the runner reads (it stops asking); the other refusals do not carry it.
      expect(await auto({ attack: false, nav: false, hold: 'pause' })).toMatchObject({ ok: false, held: false, unsupported: true });
      expect(await auto({ attack: false, nav: false, hold: 'resume' })).toMatchObject({ ok: false, held: false, unsupported: true });
      c.stop('player');
      void logs;
    });

    it('the blow and kill counts and the quest rule are kept through a hold, and the first blow after a start and after a resume is traced', async () => {
      monster(GOLEM, 5);
      const logs: string[] = [];
      const poll: { fn: (() => void) | null } = { fn: null };
      const c = controller();
      const auto = bridge(c, logs, { every: (fn) => { poll.fn = fn; return () => { poll.fn = null; }; } });
      await auto({ attack: true, nav: false, questTarget: [12698] });
      expect(logs.some((l) => /trace: start answered \d+ ms after the call/.test(l))).toBe(true);
      await step(2500);
      // The run's blows read at the poll: "You hit Sparring Golem ..." lines land in the event ring while it fights.
      api.push('chat', '(system) You hit Sparring Golem for 12 points of slashing damage!');
      poll.fn?.();
      expect(logs.filter((l) => /trace: first blow \d+ ms after start/.test(l))).toHaveLength(1);
      const held = await auto({ attack: false, nav: false, hold: 'pause' });
      expect(held.blows).toBe(1);
      const back = await auto({ attack: true, nav: false, hold: 'resume' });
      expect(back.blows).toBe(1);
      await step(500);
      api.push('chat', '(system) You hit Sparring Golem for 9 points of slashing damage!');
      poll.fn?.();
      expect(logs.filter((l) => /trace: first blow \d+ ms after resume/.test(l))).toHaveLength(1);
      // A status call repeating the options of the run going is no start: no second "start answered" line.
      await auto({ attack: true, nav: false, questTarget: [12698] });
      expect(logs.filter((l) => /trace: start answered/.test(l))).toHaveLength(1);
      expect(DEATH_POLL_MS).toBeGreaterThan(0);
      c.stop('player');
    });
  });
});

describe('the tool and port answers carry held', () => {
  it('autoplayOutput puts held in data, and the port answer reads it back; absent stays absent', () => {
    const o = autoplayOutput({ ok: true, held: true, targetDied: 2, blows: 5, message: 'Auto Fight held' });
    expect(o.data).toMatchObject({ ok: true, held: true, targetDied: 2, blows: 5 });
    expect(autoplayAnswer(o)).toMatchObject({ ok: true, held: true, targetDied: 2, blows: 5 });
    expect(autoplayOutput({ ok: true, message: 'x' }).data).not.toHaveProperty('held');
    expect(autoplayAnswer({ text: 'x', data: { ok: true } })).not.toHaveProperty('held');
    expect(autoplayAnswer(autoplayOutput({ ok: false, held: false, message: 'refused' }))).toMatchObject({ ok: false, held: false });
    expect(autoplayAnswer(autoplayOutput({ ok: false, held: false, unsupported: true, message: 'refused' }))).toMatchObject({ ok: false, held: false, unsupported: true });
    expect(autoplayAnswer(autoplayOutput({ ok: false, held: false, message: 'refused' }))).not.toHaveProperty('unsupported');
  });
});
